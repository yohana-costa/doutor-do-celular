import { Request, Response, NextFunction } from 'express';
import { HttpError } from './http';

/*
 * Freio em memoria contra tentativas em massa (ex.: testar cartoes). Sem dependencia nova.
 * Atras do Traefik + nginx o IP pode ser o mesmo para varios clientes, entao o limite por IP e
 * folgado; o apertado e por pedido.
 */
export const MSG_MUITAS_TENTATIVAS = 'Muitas tentativas. Aguarde alguns minutos ou pague com Pix / chame a loja.';

const janelas = new Map<string, number[]>();

// Registra uma tentativa; passou de `max` dentro de `ms`, lanca 429.
export function limitar(chave: string, max: number, ms: number) {
  const agora = Date.now();
  const lista = (janelas.get(chave) || []).filter((t) => agora - t < ms);
  if (lista.length >= max) {
    janelas.set(chave, lista);
    throw new HttpError(429, MSG_MUITAS_TENTATIVAS);
  }
  lista.push(agora);
  janelas.set(chave, lista);
  if (janelas.size > 5000) {
    for (const [k, v] of janelas) if (!v.some((t) => agora - t < ms)) janelas.delete(k);
    if (janelas.size > 5000) janelas.clear();
  }
}

// Middleware por IP.
export const limitePorIp = (nome: string, max: number, ms = 10 * 60 * 1000) => (req: Request, _res: Response, next: NextFunction) => {
  try {
    limitar(`ip:${nome}:${req.ip}`, max, ms);
    next();
  } catch (e) {
    next(e);
  }
};

// Contagem simples com validade (ex.: recusas de cartao por pedido).
const contagens = new Map<string, { n: number; ate: number }>();
export function contar(chave: string, ms: number) {
  const agora = Date.now();
  const c = contagens.get(chave);
  const atual = c && c.ate > agora ? { n: c.n + 1, ate: c.ate } : { n: 1, ate: agora + ms };
  contagens.set(chave, atual);
  if (contagens.size > 5000) contagens.clear();
  return atual.n;
}

// So para testes.
export function zerarLimites() {
  janelas.clear();
  contagens.clear();
}
