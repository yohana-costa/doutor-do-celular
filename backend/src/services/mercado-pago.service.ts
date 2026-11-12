import jwt from 'jsonwebtoken';
import { prisma } from '../lib/prisma';
import { config } from '../config/env';
import { HttpError, invalido } from '../lib/http';

/*
 * Mercado Pago da loja.
 *
 * "Conectar Mercado Pago" (OAuth): o app e da SMG (client_id/secret no .env). A loja autoriza
 * na conta dela e o token fica na tabela configuracoes (chave mp_conexao, fora das
 * configuracoes que a gestao le). Com esse token as vendas caem na conta da loja e a SMG
 * recebe a comissao (marketplace_fee), que o Mercado Pago so aplica quando o token foi
 * emitido pelo app da SMG.
 *
 * Este modulo so fala com a API do Mercado Pago; a regra do pedido fica em pagamentos.service.ts.
 */

const MP = config.mercadoPago;
const STATE_TTL = 15 * 60; // segundos para concluir a autorizacao
const CHAVE_CONEXAO = 'mp_conexao';
const CHAVE_COBRAR = 'mp_cobrar_online';

interface Conexao { accessToken: string; refreshToken: string; userId: string; publicKey: string; expiraEm: string | null }
interface TokenOAuth { accessToken: string; refreshToken: string; userId: string; publicKey: string; expiresIn: number }

async function ler<T>(chave: string): Promise<T | null> {
  const l = await prisma.configuracao.findUnique({ where: { chave } });
  return (l?.valor as T) ?? null;
}
const gravar = (chave: string, valor: unknown) =>
  prisma.configuracao.upsert({ where: { chave }, create: { chave, valor: valor as never }, update: { valor: valor as never } });

async function chamarOAuthToken(body: Record<string, string>): Promise<TokenOAuth> {
  const res = await fetch(`${MP.apiBaseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  });
  const d: any = await res.json().catch(() => ({}));
  if (!res.ok || !d?.access_token) throw invalido(`Falha ao conectar com o Mercado Pago: ${d?.message || d?.error || `HTTP ${res.status}`}`);
  return { accessToken: d.access_token, refreshToken: d.refresh_token || '', userId: String(d.user_id ?? ''), publicKey: d.public_key || '', expiresIn: Number(d.expires_in || 0) };
}

const expiraEm = (seg: number) => (seg ? new Date(Date.now() + seg * 1000).toISOString() : null);

/* ============ conexao (OAuth) ============ */
export const oauthConfigurado = () => !!(MP.clientId && MP.clientSecret && MP.redirectUri);

export function iniciarConexao() {
  if (!oauthConfigurado()) throw invalido('A conexão com o Mercado Pago ainda não foi configurada no servidor.');
  const state = jwt.sign({ tipo: 'mp_oauth' }, config.jwtSecret, { expiresIn: STATE_TTL });
  const p = new URLSearchParams({ client_id: MP.clientId, response_type: 'code', platform_id: 'mp', state, redirect_uri: MP.redirectUri });
  return { url: `https://auth.mercadopago.com.br/authorization?${p.toString()}` };
}

export async function finalizarConexao(code: string, state: string) {
  try {
    const p = jwt.verify(state, config.jwtSecret) as { tipo?: string };
    if (p?.tipo !== 'mp_oauth') throw new Error('state');
  } catch {
    throw invalido('Sessão de conexão expirada ou inválida. Conecte de novo.');
  }
  const t = await chamarOAuthToken({ client_id: MP.clientId, client_secret: MP.clientSecret, grant_type: 'authorization_code', code, redirect_uri: MP.redirectUri });
  const c: Conexao = { accessToken: t.accessToken, refreshToken: t.refreshToken, userId: t.userId, publicKey: t.publicKey, expiraEm: expiraEm(t.expiresIn) };
  await gravar(CHAVE_CONEXAO, c);
}

export async function desconectar() {
  await prisma.configuracao.deleteMany({ where: { chave: CHAVE_CONEXAO } });
  return statusConexao();
}

const cobrarOnline = async () => (await ler<boolean>(CHAVE_COBRAR)) !== false;

export async function statusConexao() {
  const c = await ler<Conexao>(CHAVE_CONEXAO);
  return {
    configurado: oauthConfigurado(),
    conectado: !!c?.accessToken,
    contaId: c?.userId || null,
    expiraEm: c?.expiraEm || null,
    cobrarOnline: await cobrarOnline(),
    prazoMinutos: MP.prazoPagamentoMin,
  };
}

export async function definirCobrarOnline(body: unknown) {
  await gravar(CHAVE_COBRAR, !!(body as { cobrarOnline?: unknown })?.cobrarOnline);
  return statusConexao();
}

/*
 * Token da loja. Renova pelo refresh_token quando falta menos de 1 dia para vencer
 * (o token do OAuth dura cerca de 180 dias). Sem conta conectada devolve null.
 */
export async function tokenDaLoja(): Promise<string | null> {
  const c = await ler<Conexao>(CHAVE_CONEXAO);
  if (!c?.accessToken) return null;
  const vence = c.expiraEm ? new Date(c.expiraEm).getTime() : 0;
  if (!c.refreshToken || !vence || vence - Date.now() > 24 * 3600 * 1000) return c.accessToken;
  try {
    const t = await chamarOAuthToken({ client_id: MP.clientId, client_secret: MP.clientSecret, grant_type: 'refresh_token', refresh_token: c.refreshToken });
    await gravar(CHAVE_CONEXAO, { ...c, accessToken: t.accessToken, refreshToken: t.refreshToken || c.refreshToken, expiraEm: expiraEm(t.expiresIn) });
    console.log('[mercado-pago] token da loja renovado');
    return t.accessToken;
  } catch (e) {
    console.error('[mercado-pago] falha ao renovar o token da loja', e);
    return c.accessToken;
  }
}

// Cobranca no site: conta conectada e opcao ligada na gestao.
export async function tokenSeCobrarOnline(): Promise<string | null> {
  return (await cobrarOnline()) ? tokenDaLoja() : null;
}

// O catalogo publico so precisa saber se o checkout cobra online.
export async function pagamentoOnlineAtivo() {
  const c = await ler<Conexao>(CHAVE_CONEXAO);
  return !!c?.accessToken && (await cobrarOnline());
}

/* ============ API de pagamentos ============ */
async function mp<T = any>(token: string, metodo: 'GET' | 'POST', caminho: string, body?: unknown): Promise<T> {
  const res = await fetch(`${MP.apiBaseUrl}${caminho}`, {
    method: metodo,
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const d: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error(`[mercado-pago] ${metodo} ${caminho} -> HTTP ${res.status}`, d?.message || d);
    throw new HttpError(502, 'O Mercado Pago não respondeu como esperado. Tente de novo em instantes.');
  }
  return d as T;
}

// Data no formato que o Mercado Pago aceita, com o fuso de Brasilia (-03:00).
const dataMp = (d: Date) => new Date(d.getTime() - 3 * 3600 * 1000).toISOString().replace('Z', '-03:00');

// Comissao da SMG em reais (o campo e numero na API de preferencias).
export const taxaPlataforma = (reais: number) => {
  const pct = MP.taxaPlataformaPct;
  return pct > 0 ? Math.round(reais * pct) / 100 : 0;
};

export const referenciaDe = (pedidoId: string) => `pedido-${pedidoId}`;

export interface Cobranca {
  pedidoId: string;
  numero: number;
  itens: { id: string; titulo: string; quantidade: number; preco: number }[];
  total: number;
  forma: 'pix' | 'cartao';
  expiraEm: Date;
  nome: string;
  email?: string | null;
}

// Checkout Pro com so a forma escolhida no checkout (Pix ou cartao).
export async function criarPreferencia(token: string, c: Cobranca) {
  const volta = `${config.siteUrl}/?pedido=${c.numero}`;
  const taxa = taxaPlataforma(c.total);
  const [nome, ...resto] = c.nome.trim().split(/\s+/);
  const fora = c.forma === 'pix' ? ['credit_card', 'debit_card', 'prepaid_card', 'ticket', 'atm'] : ['bank_transfer', 'ticket', 'atm'];
  const p = await mp<{ id: string; init_point: string }>(token, 'POST', '/checkout/preferences', {
    items: c.itens.map((i) => ({ id: i.id, title: i.titulo.slice(0, 250), quantity: i.quantidade, unit_price: i.preco, currency_id: 'BRL' })),
    payer: { name: nome, surname: resto.join(' ') || undefined, email: c.email || undefined },
    external_reference: referenciaDe(c.pedidoId),
    notification_url: `${config.siteUrl}/api/webhook/mercado-pago`,
    back_urls: { success: volta, pending: volta, failure: volta },
    auto_return: 'approved',
    expires: true,
    expiration_date_from: dataMp(new Date(Date.now() - 60 * 1000)),
    expiration_date_to: dataMp(c.expiraEm),
    date_of_expiration: dataMp(c.expiraEm), // vale para o Pix
    payment_methods: { excluded_payment_types: fora.map((id) => ({ id })) },
    statement_descriptor: 'DOUTOR CELULAR',
    ...(taxa > 0 ? { marketplace_fee: taxa } : {}),
  });
  return { preferenciaId: p.id, link: p.init_point };
}

export interface PagamentoMp { id: number; status: string; external_reference: string | null; transaction_amount: number; date_approved: string | null }

export const buscarPagamento = (token: string, id: string) => mp<PagamentoMp>(token, 'GET', `/v1/payments/${encodeURIComponent(id)}`);

export async function pagamentosDaReferencia(token: string, referencia: string) {
  const r = await mp<{ results: PagamentoMp[] }>(token, 'GET', `/v1/payments/search?external_reference=${encodeURIComponent(referencia)}&sort=date_created&criteria=desc&limit=20`);
  return r.results || [];
}
