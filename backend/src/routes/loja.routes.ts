import { Router } from 'express';
import * as c from '../controllers/loja.controller';
import { identificacaoOpcional } from '../middleware/auth';
import { limitePorIp } from '../lib/limite';

// Rotas publicas da loja. Pedido e OS so aparecem com o token de acesso (X-Acesso),
// com a conta do cliente dono ou depois da consulta por codigo + telefone.
const router = Router();
router.use(identificacaoOpcional);

router.get('/catalogo', c.catalogoPublico);
// Limites por IP folgados (varios clientes podem sair pelo mesmo IP do proxy); o apertado e por pedido.
router.post('/pedidos', limitePorIp('pedido', 60), c.criarPedido);
router.get('/pedidos/:numero', c.verPedido);
router.post('/pedidos/:numero/pix', limitePorIp('pix', 60), c.pagarPix);
router.post('/pedidos/:numero/cartao', limitePorIp('cartao', 40), c.pagarCartao);
router.post('/consulta', c.consultar);
router.post('/os', c.solicitarOs);
router.get('/os/:numero', c.verOs);
router.post('/os/:numero/orcamento', c.decidirOrcamento);

export default router;
