// Testes de pagarPix / pagarCartao com Mercado Pago FALSO e banco em memoria (sem credenciais, sem Postgres).
// Uso: npm run test:pagamentos
process.env.TS_NODE_PROJECT = 'backend/tsconfig.json';
process.env.TS_NODE_TRANSPILE_ONLY = '1';
require('ts-node/register');
const test = require('node:test');
const assert = require('node:assert/strict');

/* ---------- banco falso ---------- */
const novoPedido = (o = {}) => ({
  id: 'p1', numero: 101, clienteId: 'c1', unidadeId: 'u1', modalidade: 'retirada', endereco: null, pagamento: 'pix',
  status: 'recebido', total: 50, estoqueAplicado: false, concluidoEm: null, origem: 'site', observacao: null,
  pagamentoStatus: 'pendente', pagamentoPreferenciaId: null, pagamentoLink: null, pagamentoId: null,
  pagamentoExpiraEm: new Date(Date.now() + 20 * 60000), pagoEm: null, criadoEm: new Date(), atualizadoEm: new Date(),
  itens: [{ produtoId: 'x', chave: '', nome: 'Capa', variacaoNome: null, preco: 50, quantidade: 1, sku: 'S1' }],
  historico: [], cliente: { id: 'c1', nome: 'Maria Silva', telefone: '11999999999', email: null },
  ...o,
});
let db = {};
let travaFim = Promise.resolve();
const fake = {
  configuracao: {
    findUnique: async ({ where }) => where.chave === 'mp_conexao' ? { valor: { accessToken: 'tok', refreshToken: '', userId: '1', publicKey: 'pub', expiraEm: null } } : null,
  },
  pedido: {
    findUnique: async ({ where }) => Object.values(db).find((p) => p.numero === where.numero || p.id === where.id) || null,
    findUniqueOrThrow: async ({ where }) => {
      const p = Object.values(db).find((x) => x.numero === where.numero || x.id === where.id);
      if (!p) throw new Error('nao achou');
      return p;
    },
    update: async ({ where, data }) => {
      const p = db[where.id];
      const { historico, ...resto } = data;
      Object.assign(p, resto);
      if (historico?.create) p.historico.push({ criadoEm: new Date(), status: historico.create.status, observacao: historico.create.observacao });
      return p;
    },
    updateMany: async () => ({ count: 0 }),
  },
  pedidoHistorico: {
    findFirst: async ({ where }) => (db[where.pedidoId].historico.find((h) => h.observacao === where.observacao) ? { id: 'h' } : null),
    create: async ({ data }) => { db[data.pedidoId].historico.push({ criadoEm: new Date(), status: data.status, observacao: data.observacao }); },
  },
  $queryRaw: async () => [{ id: 'p1' }],
  // a transacao serializa (como o FOR UPDATE faz com a mesma linha)
  $transaction: async (fn) => {
    const anterior = travaFim;
    let solta;
    travaFim = new Promise((r) => { solta = r; });
    await anterior;
    try { return await fn(fake); } finally { solta(); }
  },
};
require('../../backend/src/lib/prisma').prisma = fake;

/* ---------- Mercado Pago falso ---------- */
let mpPag, idem, chamadas, proximoCartao, atrasoMs;
async function resetMp() {
  mpPag = {}; idem = {}; chamadas = { criar: [], cancelar: [] }; proximoCartao = { status: 'approved' }; atrasoMs = 0;
}
global.fetch = async (url, init = {}) => {
  const u = new URL(url);
  const metodo = init.method || 'GET';
  const resp = (status, body) => ({ ok: status < 400, status, json: async () => body });
  if (metodo === 'POST' && u.pathname === '/v1/payments') {
    const chave = init.headers['X-Idempotency-Key'];
    if (idem[chave]) return resp(201, mpPag[idem[chave]]);
    if (atrasoMs) await new Promise((r) => setTimeout(r, atrasoMs));
    const b = JSON.parse(init.body);
    chamadas.criar.push({ b, chave });
    const id = 1000 + chamadas.criar.length;
    const base = { id, external_reference: b.external_reference, transaction_amount: b.transaction_amount, date_approved: null };
    mpPag[id] = b.payment_method_id === 'pix'
      ? { ...base, status: 'pending', point_of_interaction: { transaction_data: { qr_code: 'PIX-' + id, qr_code_base64: 'QR' + id } } }
      : { ...base, status: proximoCartao.status, status_detail: proximoCartao.detail, date_approved: proximoCartao.status === 'approved' ? new Date().toISOString() : null };
    idem[chave] = id;
    return resp(201, mpPag[id]);
  }
  const m = u.pathname.match(/^\/v1\/payments\/(\d+)$/);
  if (m && metodo === 'GET') return resp(200, mpPag[m[1]]);
  if (m && metodo === 'PUT') { chamadas.cancelar.push(m[1]); mpPag[m[1]].status = 'cancelled'; return resp(200, mpPag[m[1]]); }
  return resp(404, { message: 'rota falsa' });
};

const pg = require('../../backend/src/services/pagamentos.service');
const { zerarLimites } = require('../../backend/src/lib/limite');
const dono = { cliente: { id: 'c1' } };
const outro = { cliente: { id: 'c2' } };
const cartao = (t = 'tok-abcdefgh') => ({ token: t, payment_method_id: 'visa', installments: 1, payer: { email: 'a@b.com' } });
const antes = () => { db = { p1: novoPedido() }; zerarLimites(); resetMp(); };

test('cartao aprovado paga o pedido', async () => {
  antes();
  const r = await pg.pagarCartao(101, dono, cartao());
  assert.equal(r.status, 'approved');
  assert.equal(r.order.payment.status, 'pago');
  assert.equal(chamadas.criar[0].b.external_reference, 'pedido-p1');
  assert.equal(chamadas.criar[0].b.binary_mode, true);
  assert.equal(chamadas.criar[0].b.statement_descriptor, 'DOUTOR CELULAR');
  assert.equal(chamadas.criar[0].b.application_fee, 1);
});

test('cartao recusado devolve mensagem e deixa tentar de novo; depois de 2 recusas a mensagem e generica', async () => {
  antes();
  proximoCartao = { status: 'rejected', detail: 'cc_rejected_bad_filled_security_code' };
  const a = await pg.pagarCartao(101, dono, cartao('tok-00000001'));
  assert.equal(a.status, 'rejected');
  assert.match(a.message, /CVV/);
  assert.equal(db.p1.pagamentoStatus, 'pendente');
  const b = await pg.pagarCartao(101, dono, cartao('tok-00000002'));
  assert.match(b.message, /CVV/);
  const c = await pg.pagarCartao(101, dono, cartao('tok-00000003'));
  assert.doesNotMatch(c.message, /CVV|limite|número|validade/);
  assert.equal(c.message, 'Pagamento não aprovado. Tente outro cartão ou pague com Pix.');
  assert.equal(c.status_detail, undefined);
});

test('6a tentativa de cartao no mesmo pedido responde 429', async () => {
  antes();
  proximoCartao = { status: 'rejected', detail: 'cc_rejected_other_reason' };
  for (let i = 0; i < 5; i++) await pg.pagarCartao(101, dono, cartao('tok-0000000' + i));
  await assert.rejects(() => pg.pagarCartao(101, dono, cartao('tok-00000009')), (e) => e.status === 429 && /Muitas tentativas/.test(e.message));
});

test('Pix e reaproveitado enquanto vale', async () => {
  antes();
  const a = await pg.pagarPix(101, dono, {});
  const b = await pg.pagarPix(101, dono, {});
  assert.equal(a.status, 'pending');
  assert.equal(a.qrCode, b.qrCode);
  assert.equal(chamadas.criar.length, 1);
  assert.equal(db.p1.pagamentoLink, 'pix');
  assert.equal(db.p1.pagamentoId, String(1001));
});

test('duplo toque no Pix cria um unico pagamento', async () => {
  antes();
  atrasoMs = 30;
  const [a, b] = await Promise.all([pg.pagarPix(101, dono, {}), pg.pagarPix(101, dono, {})]);
  assert.equal(chamadas.criar.length, 1);
  assert.equal(a.qrCode, b.qrCode);
  assert.ok(!chamadas.criar[0].chave.includes('NaN'));
});

test('pedido expirado responde 409', async () => {
  antes();
  db.p1.pagamentoExpiraEm = new Date(Date.now() - 1000);
  await assert.rejects(() => pg.pagarPix(101, dono, {}), (e) => e.status === 409);
  await assert.rejects(() => pg.pagarCartao(101, dono, cartao()), (e) => e.status === 409);
});

test('pedido ja pago responde 409', async () => {
  antes();
  db.p1.pagamentoStatus = 'pago';
  await assert.rejects(() => pg.pagarPix(101, dono, {}), (e) => e.status === 409 && /já está pago/.test(e.message));
});

test('outro cliente ou sem token nao paga o pedido', async () => {
  antes();
  await assert.rejects(() => pg.pagarPix(101, outro, {}), (e) => e.status === 401);
  await assert.rejects(() => pg.pagarCartao(101, outro, cartao()), (e) => e.status === 401);
  await assert.rejects(() => pg.pagarPix(101, {}, {}), (e) => e.status === 401);
  assert.equal(chamadas.criar.length, 0);
});

test('com Pix pendente, o cartao cancela o Pix antes de cobrar', async () => {
  antes();
  await pg.pagarPix(101, dono, {});
  const r = await pg.pagarCartao(101, dono, cartao());
  assert.equal(r.status, 'approved');
  assert.deepEqual(chamadas.cancelar, ['1001']);
  assert.equal(mpPag[1001].status, 'cancelled');
});

test('Pix ja pago no Mercado Pago: cartao nao cobra e responde 409', async () => {
  antes();
  await pg.pagarPix(101, dono, {});
  mpPag[1001].status = 'approved';
  await assert.rejects(() => pg.pagarCartao(101, dono, cartao()), (e) => e.status === 409);
  assert.equal(chamadas.criar.length, 1);
  assert.equal(db.p1.pagamentoStatus, 'pago');
});

test('Pix novo depois de cancelado usa outra chave de idempotencia', async () => {
  antes();
  proximoCartao = { status: 'rejected', detail: 'cc_rejected_other_reason' };
  await pg.pagarPix(101, dono, {});
  await pg.pagarCartao(101, dono, cartao()); // cancela o Pix e e recusado
  const novo = await pg.pagarPix(101, dono, {});
  assert.equal(chamadas.criar.filter((c) => c.b.payment_method_id === 'pix').length, 2);
  assert.equal(novo.qrCode, 'PIX-1003');
});

test('pagamento aprovado duplicado registra aviso no historico, sem mudar o status', async () => {
  antes();
  await pg.pagarCartao(101, dono, cartao());
  const dup = { id: 777, status: 'approved', external_reference: 'pedido-p1', transaction_amount: 50, date_approved: new Date().toISOString() };
  await pg.processarAviso({ type: 'payment', 'data.id': '777' }, {}).catch(() => {});
  mpPag[777] = dup;
  await pg.processarAviso({ type: 'payment', 'data.id': '777' }, {});
  await pg.processarAviso({ type: 'payment', 'data.id': '777' }, {}); // reenvio do aviso nao duplica o registro
  const avisos = db.p1.historico.filter((h) => /Pagamento duplicado: estornar no Mercado Pago/.test(h.observacao));
  assert.equal(avisos.length, 1);
  assert.equal(db.p1.pagamentoStatus, 'pago');
  assert.equal(db.p1.pagamentoId, '1001');
});
