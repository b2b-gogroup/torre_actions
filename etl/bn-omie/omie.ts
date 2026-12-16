import { logger } from "../shared/logger.js";

type Json = Record<string, any>;
const espera = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type Unidade = "RJ" | "SP" | "ES" | "MG";
// CNPJ raiz 38.232.136. Conferido em 16/12/2026 por ListarEmpresas: cada chave enxerga só o seu CNPJ.
const SUFIXO: Record<Unidade, string> = { RJ: "0001", SP: "0002", ES: "0003", MG: "0005" };

export class ClienteInativo extends Error {}

/** Só leitura. O Omie bloqueia a chave por 30 min na 10ª chamada errada (HTTP 425): nunca insistir nele. */
export async function omie(u: Unidade, path: string, call: string, param: Json): Promise<Json> {
  const app_key = process.env[`OMIE_BN_${SUFIXO[u]}_KEY`];
  const app_secret = process.env[`OMIE_BN_${SUFIXO[u]}_SECRET`];
  if (!app_key || !app_secret) throw new Error(`OMIE_BN_${SUFIXO[u]}_KEY/_SECRET não definidos`);
  if (!/^(Listar|Consultar)/.test(call)) throw new Error(`omie: ${call} não é leitura`);

  for (let t = 1; ; t++) {
    let motivo: string;
    try {
      const r = await fetch(`https://app.omie.com.br/api/v1/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(90_000),
        body: JSON.stringify({ call, app_key, app_secret, param: [param] }),
      });
      const j = (await r.json()) as Json;
      if (!j.faultstring) return j;
      if (/n[aã]o existem registros/i.test(j.faultstring)) return { total_de_paginas: 0 };
      if (/inativo/i.test(j.faultstring)) throw new ClienteInativo();
      motivo = `${r.status} ${j.faultstring}`;
      if (r.status === 425) t = 99;
    } catch (e) {
      if (e instanceof ClienteInativo) throw e;
      motivo = e instanceof Error ? e.message : String(e);
    }
    if (t >= 4) throw new Error(`omie ${u} ${call}: ${motivo}`);
    logger.warn(`omie ${u} ${call} tentativa ${t}: ${motivo}`);
    await espera(62_000); // a mesma requisição só é atendida de novo depois de 60 s
  }
}

export async function listar(u: Unidade, path: string, call: string, chave: string, param: Json): Promise<Json[]> {
  const out: Json[] = [];
  for (let pagina = 1, total = 1; pagina <= total; pagina++) {
    const j = await omie(u, path, call, { ...param, pagina, registros_por_pagina: 100 });
    total = j.total_de_paginas ?? 0;
    out.push(...(j[chave] ?? []));
    await espera(260); // teto de 240 chamadas/min por chave e método
  }
  return out;
}
