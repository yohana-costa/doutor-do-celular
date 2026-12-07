import * as catalogo from '../services/catalogo.service';
import * as pedidos from '../services/pedidos.service';
import * as os from '../services/os.service';
import * as pagamentos from '../services/pagamentos.service';
import { h, numeroDe } from './_handler';

export const catalogoPublico = h(async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  return catalogo.carregarCatalogo();
});
export const criarPedido = h((req) => pagamentos.criarPedidoComPagamento(req.body, req.cliente), 201);
// confere o pagamento online antes de devolver (volta do Mercado Pago)
export const verPedido = h((req) => pagamentos.verPedidoComPagamento(numeroDe(req.params.numero), req));
export const pagarPix = h((req) => pagamentos.pagarPix(numeroDe(req.params.numero), req, req.body));
export const pagarCartao = h((req) => pagamentos.pagarCartao(numeroDe(req.params.numero), req, req.body));
export const consultar = h((req) => pedidos.consultar(req.body));
export const solicitarOs = h((req) => os.solicitar(req.body, req.cliente), 201);
export const verOs = h((req) => os.verOsCliente(numeroDe(req.params.numero), req));
export const decidirOrcamento = h((req) => os.decidirOrcamento(numeroDe(req.params.numero), req.body, req));
