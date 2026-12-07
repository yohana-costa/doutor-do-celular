import { prisma } from '../lib/prisma';
import { config } from '../config/env';
import { z } from 'zod';
import { HttpError, conflito } from '../lib/http';
import { limitar, contar } from '../lib/limite';
import { AcessoPayload, ClientePayload } from '../lib/jwt';
import { incluirPedido, pedidoFront } from '../lib/serializar';
import * as pedidos from './pedidos.service';
import * as mp from './mercado-pago.service';

/*
 * Pedido pago pelo site (checkout transparente).
 * - Com a conta do Mercado Pago conectada e a cobranca ligada, Pix e cartao sao pagos DENTRO do
 *   site: o pedido nasce "aguardando pagamento" por alguns minutos e o navegador chama
 *   pagarPix / pagarCartao. Os dados do cartao nunca passam pelo nosso servidor (so o token
 *   gerado pelo Mercado Pago). Pagar na retirada segue como antes. O estoque nao muda: a baixa
 *   continua quando a loja confirma o pedido.
 * - O pagamento aprovado chega por tres caminhos: resposta do cartao, aviso do Mercado Pago
 *   (notification_url) e conciliacao a cada 2 minutos. Todos consultam a API com o token da
 *   loja antes de marcar como pago, entao um aviso forjado nao paga nada.
 * - Sem pagamento dentro do prazo, o pedido ainda nao tratado pela loja e cancelado.
 */

type Ident = { acesso?: AcessoPayload; cliente?: ClientePayload };
type OrderFront = ReturnType<typeof pedidoFront>;

// A chave publica so vai ao navegador enquanto o pagamento esta pendente (formulario do cartao).
const comChave = (order: OrderFront, publicKey: string | null): OrderFront =>
  order.payment && order.payment.status === 'pendente' ? { ...order, payment: { ...order.payment, publicKey } as OrderFront['payment'] } : order;

export async function criarPedidoComPagamento(body: unknown, cliente?: ClientePayload) {
  const token = await mp.tokenSeCobrarOnline();
  const expiraEm = new Date(Date.now() + config.mercadoPago.prazoPagamentoMin * 60 * 1000);
  const r = await pedidos.criarPedido(body, cliente, token ? { expiraEm } : null);
  if (!token || !r.cobrar) return { order: r.order, access: r.access };
  const publicKey = await mp.chavePublica();
  if (!publicKey) {
    // sem chave publica o formulario de cartao nao funciona: nao deixa o pedido aberto como se fosse pago
    await prisma.pedido.update({
      where: { id: r.pedidoId },
      data: { status: 'cancelado', pagamentoStatus: 'cancelado', historico: { create: { status: 'cancelado', observacao: 'Não foi possível preparar o pagamento online' } } },
    });
    console.error('[pagamento] conexao do Mercado Pago sem chave publica; reconecte a conta. Pedido', r.order.id);
    throw new HttpError(502, 'Não foi possível preparar o pagamento agora. Tente de novo em instantes.');
  }
  return { order: comChave(r.order, publicKey), access: r.access };
}

/* ============ checkout transparente ============ */
const CARTAO_RECUSADO: Record<string, string> = {
  cc_rejected_insufficient_amount: 'Cartão sem limite suficiente. Tente outro cartão ou pague com Pix.',
  cc_rejected_bad_filled_security_code: 'Código de segurança (CVV) incorreto. Confira e tente de novo.',
  cc_rejected_bad_filled_date: 'Data de validade incorreta. Confira e tente de novo.',
  cc_rejected_bad_filled_card_number: 'Número do cartão incorreto. Confira e tente de novo.',
  cc_rejected_bad_filled_other: 'Algum dado do cartão está incorreto. Confira e tente de novo.',
  cc_rejected_call_for_authorize: 'O banco pediu autorização para esta compra. Ligue para o banco ou pague com Pix.',
  cc_rejected_card_disabled: 'Cartão bloqueado ou não habilitado. Ligue para o banco ou pague com Pix.',
  cc_rejected_duplicated_payment: 'Este pagamento já foi feito. Confira seu pedido.',
  cc_rejected_high_risk: 'O pagamento foi recusado pela análise de segurança. Tente com Pix.',
  cc_rejected_max_attempts: 'Muitas tentativas com este cartão. Use outro cartão ou Pix.',
};
const MSG_RECUSADO = 'Pagamento não aprovado. Confira os dados, tente outro cartão ou pague com Pix.';
const MSG_GENERICA = 'Pagamento não aprovado. Tente outro cartão ou pague com Pix.';
const emailPadrao = (n: number) => `cliente.pedido${n}@doutordocelular.com.br`;

// Mesmo acesso do verPedido (cliente logado ou token do pedido); nunca paga pedido de outro cliente.
async function pedidoParaPagar(numero: number, ident: Ident) {
  await pedidos.verPedidoCliente(numero, ident);
  const p = await prisma.pedido.findUniqueOrThrow({ where: { numero }, include: { itens: true, cliente: true } });
  if (p.pagamentoStatus === 'pago') throw conflito('Este pedido já está pago.');
  if (p.pagamentoStatus !== 'pendente' || (p.pagamentoExpiraEm && p.pagamentoExpiraEm.getTime() < Date.now()) || p.status === 'cancelado') {
    throw conflito('O prazo para pagar este pedido acabou. Faça o pedido de novo.');
  }
  const token = await mp.tokenDaLoja();
  if (!token) throw conflito('O pagamento online está desligado. Combine o pagamento com a loja.');
  return { p, token, total: Number(p.total) };
}
const tituloDe = (p: { numero: number; itens: { nome: string; variacaoNome?: string | null; quantidade: number }[] }) =>
  `Doutor do Celular: pedido nº ${p.numero} (${p.itens.map((i) => `${i.quantidade}x ${i.nome}${i.variacaoNome ? ` ${i.variacaoNome}` : ''}`).join(', ')})`.slice(0, 250);

const respostaPix = (qr: { qr_code?: string; qr_code_base64?: string }, expiresAt: string | null) =>
  ({ status: 'pending', qrCode: qr.qr_code as string, qrImage: qr.qr_code_base64 || null, expiresAt });

// Pix: devolve o QR Code e o copia e cola. Reabrir a tela devolve o mesmo Pix enquanto valer.
// A linha do pedido fica travada enquanto o Pix e gerado, entao duas chamadas simultaneas
// (duplo toque, duas abas) geram um unico Pix.
export async function pagarPix(numero: number, ident: Ident, body: unknown) {
  const { p: pedido, token } = await pedidoParaPagar(numero, ident);
  limitar(`pix:${pedido.id}`, 10, 10 * 60 * 1000);
  const email = z.object({ email: z.string().trim().email().max(120).optional().catch(undefined) }).parse(body || {}).email;
  const r = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "pedidos" WHERE "id" = ${pedido.id} FOR UPDATE`;
    const p = await tx.pedido.findUniqueOrThrow({ where: { id: pedido.id }, include: { itens: true, cliente: true } });
    if (p.pagamentoStatus === 'pago') throw conflito('Este pedido já está pago.');
    if (p.pagamentoStatus !== 'pendente') throw conflito('O prazo para pagar este pedido acabou. Faça o pedido de novo.');
    const expiresAt = p.pagamentoExpiraEm?.toISOString() || null;
    if (p.pagamentoId && p.pagamentoLink === 'pix') {
      const atual = await mp.lerPagamento(token, p.pagamentoId);
      const qr = atual.point_of_interaction?.transaction_data;
      if (atual.status === 'pending' && qr?.qr_code) return { pix: respostaPix(qr, expiresAt) };
      if (atual.status === 'approved') return { aprovado: atual }; // aplicado fora da transacao (ele trava a mesma linha)
    }
    const taxa = mp.taxaPlataforma(Number(p.total));
    const [nome, ...resto] = p.cliente.nome.trim().split(/\s+/);
    // chave estavel: mesma para chamadas simultaneas; muda quando o Pix anterior foi cancelado/expirou
    const idem = `pix-${p.id}-${p.pagamentoExpiraEm?.getTime() ?? 0}-${p.pagamentoId ?? 0}`;
    const c = await mp.criarPagamento(token, {
      transaction_amount: Number(p.total),
      description: tituloDe(p),
      payment_method_id: 'pix',
      payer: { email: email || p.cliente.email || emailPadrao(p.numero), first_name: nome, last_name: resto.join(' ') || undefined },
      external_reference: mp.referenciaDe(p.id),
      notification_url: `${config.siteUrl}/api/webhook/mercado-pago`,
      date_of_expiration: mp.dataMp(p.pagamentoExpiraEm || new Date(Date.now() + 30 * 60000)),
      statement_descriptor: 'DOUTOR CELULAR',
      ...(taxa > 0 ? { application_fee: taxa } : {}),
    }, idem);
    const qr = c.point_of_interaction?.transaction_data;
    if (!qr?.qr_code) {
      console.error('[pagamento] Pix sem QR Code', p.id, c.status, c.status_detail);
      throw new HttpError(502, 'Não foi possível gerar o Pix agora. Tente de novo em instantes.');
    }
    await tx.pedido.update({ where: { id: p.id }, data: { pagamentoId: String(c.id), pagamentoLink: 'pix' } });
    return { pix: respostaPix(qr, expiresAt) };
  }, { timeout: 30000, maxWait: 10000 });
  if ('aprovado' in r && r.aprovado) {
    await aplicarPagamento(r.aprovado);
    return { status: 'approved' };
  }
  return r.pix as ReturnType<typeof respostaPix>;
}

// Evita cobranca em dobro: com um Pix em aberto, ele e cancelado antes de cobrar o cartao.
// Se o Pix ja foi pago, o pedido fica pago e o cartao nao e cobrado.
async function cancelarPixPendente(p: { id: string; pagamentoId: string | null; pagamentoLink: string | null }, token: string) {
  if (!p.pagamentoId || p.pagamentoLink !== 'pix') return;
  const atual = await mp.lerPagamento(token, p.pagamentoId);
  if (atual.status === 'approved') {
    await aplicarPagamento(atual);
    throw conflito('Este pedido já está pago.');
  }
  if (atual.status === 'pending' || atual.status === 'in_process') await mp.cancelarPagamento(token, p.pagamentoId);
}

// Cartao: o navegador manda o token gerado pelo formulario do Mercado Pago. Aprovado na hora vira
// pago; recusado devolve o motivo em portugues.
const cartaoSchema = z.object({
  token: z.string().min(8).max(200),
  payment_method_id: z.string().min(2).max(40),
  issuer_id: z.union([z.string(), z.number()]).optional().nullable(),
  installments: z.number().int().min(1).max(12).default(1),
  payer: z.object({
    email: z.string().trim().email('Informe um e-mail válido.').max(120),
    identification: z.object({ type: z.string().max(10), number: z.string().max(20) }).optional().nullable(),
  }),
});
export async function pagarCartao(numero: number, ident: Ident, body: unknown) {
  const d = cartaoSchema.parse(body);
  const { p, token, total } = await pedidoParaPagar(numero, ident);
  limitar(`cartao:${p.id}`, 5, 10 * 60 * 1000); // so conta quem tem acesso ao pedido
  await cancelarPixPendente(p, token);
  const taxa = mp.taxaPlataforma(total);
  const r = await mp.criarPagamento(token, {
    transaction_amount: total,
    token: d.token,
    description: tituloDe(p),
    installments: d.installments,
    payment_method_id: d.payment_method_id,
    ...(d.issuer_id ? { issuer_id: Number(d.issuer_id) } : {}),
    payer: { email: d.payer.email, ...(d.payer.identification?.number ? { identification: d.payer.identification } : {}) },
    external_reference: mp.referenciaDe(p.id),
    notification_url: `${config.siteUrl}/api/webhook/mercado-pago`,
    statement_descriptor: 'DOUTOR CELULAR',
    binary_mode: true, // aprova ou recusa na hora, sem ficar "em analise"
    ...(taxa > 0 ? { application_fee: taxa } : {}),
  }, `card-${p.id}-${d.token}`);
  if (r.status === 'approved') {
    await aplicarPagamento(r);
    return { status: 'approved', order: pedidoFront(await prisma.pedido.findUniqueOrThrow({ where: { id: p.id }, include: incluirPedido })) };
  }
  console.log(`[pagamento] cartao recusado no pedido ${p.numero}: ${r.status} ${r.status_detail}`);
  // depois de 2 recusas o motivo detalhado (CVV, numero, limite) deixa de ser devolvido: evita testar cartoes
  const recusas = contar(`recusas:${p.id}`, 30 * 60 * 1000);
  return { status: r.status, message: recusas > 2 ? MSG_GENERICA : CARTAO_RECUSADO[r.status_detail || ''] || MSG_RECUSADO };
}

/* ============ aplicar o resultado de um pagamento ============ */
const PREFIXO = 'pedido-';
const ABERTO_SEM_LOJA = ['recebido', 'aguardando']; // a loja ainda nao tratou o pedido

async function aplicarPagamento(p: mp.PagamentoMp) {
  const ref = p.external_reference || '';
  if (!ref.startsWith(PREFIXO)) return;
  const id = ref.slice(PREFIXO.length);
  if (p.status === 'approved') {
    await prisma.$transaction(async (tx) => {
      const trava = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "pedidos" WHERE "id" = ${id} FOR UPDATE`;
      if (!trava.length) return;
      const o = await tx.pedido.findUniqueOrThrow({ where: { id } });
      if (o.pagamentoStatus === 'pago') {
        // segundo pagamento aprovado para o mesmo pedido: nao muda o status, so avisa a loja
        if (o.pagamentoId && o.pagamentoId !== String(p.id)) {
          const obs = `Pagamento duplicado: estornar no Mercado Pago (pagamento ${p.id})`;
          const ja = await tx.pedidoHistorico.findFirst({ where: { pedidoId: id, observacao: obs }, select: { id: true } });
          if (!ja) {
            await tx.pedidoHistorico.create({ data: { pedidoId: id, status: o.status, observacao: obs } });
            console.error(`[pagamento] pedido ${o.numero} recebeu pagamento duplicado ${p.id} (pago com ${o.pagamentoId}): estornar`);
          }
        }
        return;
      }
      // pago depois de expirar: o pedido volta para a fila da loja (o estoque nunca foi baixado)
      const reabrir = o.status === 'cancelado' && o.pagamentoStatus === 'expirado';
      await tx.pedido.update({
        where: { id },
        data: {
          pagamentoStatus: 'pago',
          pagamentoId: String(p.id),
          pagoEm: p.date_approved ? new Date(p.date_approved) : new Date(),
          ...(reabrir ? { status: 'recebido' } : {}),
          historico: {
            create: {
              status: reabrir ? 'recebido' : o.status,
              observacao: reabrir ? 'Pagamento aprovado depois do prazo; pedido reaberto' : o.status === 'cancelado' ? 'Pagamento aprovado com o pedido cancelado: estornar ou retomar' : 'Pagamento online aprovado',
            },
          },
        },
      });
      console.log(`[pagamento] pedido ${o.numero} pago (pagamento ${p.id})`);
    });
  } else if (p.status === 'refunded' || p.status === 'charged_back') {
    await prisma.pedido.updateMany({ where: { id, pagamentoId: String(p.id) }, data: { pagamentoStatus: 'estornado' } });
  }
  // rejected / cancelled / pending: o cliente ainda pode tentar de novo na mesma pagina ate o prazo
}

async function conferirPedido(token: string, id: string) {
  const lista = await mp.pagamentosDaReferencia(token, mp.referenciaDe(id));
  const aprovado = lista.find((p) => p.status === 'approved');
  if (aprovado) await aplicarPagamento(aprovado);
  return !!aprovado;
}

/* ============ aviso do Mercado Pago (webhook) ============ */
// Aceita os dois formatos: ?type=payment&data.id=123 (webhook) e ?topic=payment&id=123 (IPN).
export async function processarAviso(query: Record<string, unknown>, body: any) {
  const tipo = String(body?.type || query.type || query.topic || '');
  const pagamentoId = String(body?.data?.id || query['data.id'] || (tipo === 'payment' ? query.id : '') || '');
  if (tipo !== 'payment' || !/^\d+$/.test(pagamentoId)) return;
  const token = await mp.tokenDaLoja();
  if (!token) return;
  await aplicarPagamento(await mp.buscarPagamento(token, pagamentoId));
}

/* ============ pedido visto pelo cliente (volta do pagamento) ============ */
// Mesmo controle de acesso do pedido; se ainda nao estiver pago, confere no Mercado Pago antes.
export async function verPedidoComPagamento(numero: number, ident: Ident) {
  const r = await pedidos.verPedidoCliente(numero, ident);
  const pay = r.order.payment;
  if (!pay || (pay.status !== 'pendente' && pay.status !== 'expirado')) return r;
  const token = await mp.tokenDaLoja();
  if (!token) return r;
  try {
    const o = await prisma.pedido.findUniqueOrThrow({ where: { numero }, select: { id: true } });
    if (await conferirPedido(token, o.id)) return { order: pedidoFront(await prisma.pedido.findUniqueOrThrow({ where: { numero }, include: incluirPedido })) };
  } catch (e) {
    console.error('[pagamento] falha ao consultar o pedido', numero, e);
  }
  // a chave publica acompanha o pedido enquanto o pagamento estiver pendente
  return { order: comChave(r.order, pay.status === 'pendente' ? await mp.chavePublica() : null) };
}

/* ============ conciliacao periodica ============ */
let rodando = false;
export async function conciliar() {
  if (rodando) return;
  rodando = true;
  try {
    const agora = Date.now();
    const lista = await prisma.pedido.findMany({
      where: {
        OR: [
          { pagamentoStatus: 'pendente' },
          // expirado ha pouco: o Pix pode ter sido pago no ultimo minuto
          { pagamentoStatus: 'expirado', pagamentoExpiraEm: { gte: new Date(agora - 6 * 3600 * 1000) } },
        ],
      },
      select: { id: true, numero: true, status: true, pagamentoStatus: true, pagamentoExpiraEm: true },
      take: 200,
    });
    if (!lista.length) return;
    const token = await mp.tokenDaLoja();
    for (const o of lista) {
      let pago = false;
      if (token) {
        try { pago = await conferirPedido(token, o.id); }
        catch (e) { console.error('[pagamento] conciliacao falhou para o pedido', o.numero, e); continue; }
      }
      // 2 minutos de folga depois do prazo para o aviso de um pagamento de ultima hora chegar
      const venceu = o.pagamentoExpiraEm && o.pagamentoExpiraEm.getTime() + 2 * 60 * 1000 < agora;
      if (pago || o.pagamentoStatus !== 'pendente' || !venceu) continue;
      if (ABERTO_SEM_LOJA.includes(o.status)) {
        const r = await prisma.pedido.updateMany({ where: { id: o.id, pagamentoStatus: 'pendente', status: { in: ABERTO_SEM_LOJA } }, data: { status: 'cancelado', pagamentoStatus: 'expirado' } });
        if (r.count) {
          await prisma.pedidoHistorico.create({ data: { pedidoId: o.id, status: 'cancelado', observacao: 'Pagamento online não concluído no prazo' } });
          console.log(`[pagamento] pedido ${o.numero} expirou sem pagamento e foi cancelado`);
        }
      } else {
        // a loja ja seguiu com o pedido: so registra que o link venceu
        await prisma.pedido.updateMany({ where: { id: o.id, pagamentoStatus: 'pendente' }, data: { pagamentoStatus: 'expirado' } });
      }
    }
  } catch (e) {
    console.error('[pagamento] falha na conciliação', e);
  } finally {
    rodando = false;
  }
}
