import { prisma } from '../lib/prisma';
import { config } from '../config/env';
import { HttpError } from '../lib/http';
import { AcessoPayload, ClientePayload } from '../lib/jwt';
import { incluirPedido, pedidoFront } from '../lib/serializar';
import * as pedidos from './pedidos.service';
import * as mp from './mercado-pago.service';

/*
 * Pedido pago pelo site.
 * - Com a conta do Mercado Pago conectada e a cobranca ligada, Pix e cartao viram um link do
 *   Checkout Pro e o pedido fica "aguardando pagamento" por alguns minutos. Pagar na retirada
 *   segue como antes. O estoque nao muda: a baixa continua quando a loja confirma o pedido.
 * - O pagamento aprovado chega por dois caminhos: o aviso do Mercado Pago (notification_url
 *   da preferencia) e a conciliacao a cada 2 minutos. Os dois consultam a API com o token
 *   da loja antes de marcar como pago, entao um aviso forjado nao paga nada.
 * - Sem pagamento dentro do prazo, o pedido ainda nao tratado pela loja e cancelado.
 */

export async function criarPedidoComPagamento(body: unknown, cliente?: ClientePayload) {
  const token = await mp.tokenSeCobrarOnline();
  const expiraEm = new Date(Date.now() + config.mercadoPago.prazoPagamentoMin * 60 * 1000);
  const r = await pedidos.criarPedido(body, cliente, token ? { expiraEm } : null);
  if (!token || !r.cobrar) return { order: r.order, access: r.access };
  try {
    const o = r.order;
    const p = await mp.criarPreferencia(token, {
      pedidoId: r.pedidoId,
      numero: o.num,
      itens: o.items.map((l) => ({ id: l.sku, titulo: l.variant ? `${l.name} (${l.variant})` : l.name, quantidade: l.qty, preco: l.price })),
      total: o.total,
      forma: r.forma === 'cartao' ? 'cartao' : 'pix',
      expiraEm,
      nome: o.customer.name,
      email: o.customer.email,
    });
    const atualizado = await prisma.pedido.update({
      where: { id: r.pedidoId },
      data: { pagamentoPreferenciaId: p.preferenciaId, pagamentoLink: p.link },
      include: incluirPedido,
    });
    return { order: pedidoFront(atualizado), access: r.access };
  } catch (e) {
    // sem link de pagamento o pedido nao pode ficar aberto como se fosse pago
    await prisma.pedido.update({
      where: { id: r.pedidoId },
      data: { status: 'cancelado', pagamentoStatus: 'cancelado', historico: { create: { status: 'cancelado', observacao: 'Não foi possível gerar o pagamento online' } } },
    });
    console.error('[pagamento] falha ao criar a cobranca do pedido', r.order.id, e);
    throw new HttpError(502, 'Não foi possível gerar o pagamento agora. Tente de novo em instantes.');
  }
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
      if (o.pagamentoStatus === 'pago') return;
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
export async function verPedidoComPagamento(numero: number, ident: { acesso?: AcessoPayload; cliente?: ClientePayload }) {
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
  return r;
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
