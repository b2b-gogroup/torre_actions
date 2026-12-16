/**
 * BN Cachos (Omie) → bn_fato_pedidos. Doc: docs/modulos/bn-cachos.md
 *
 * Só atacado e só produto BN. Régua conferida com o painel da BN (B2B + Rede, líquido de devolução).
 * Não escreve em fato_pedidos: quem publica é fn_bn_publicar(), conforme bn_config.
 * Roda em repositório público: nunca logar nome nem CNPJ de cliente.
 *
 * BN_INICIO / BN_FIM (YYYY-MM-DD): janela por emissão. Padrão: 1º dia do mês anterior até hoje.
 */
import { randomUUID } from "node:crypto";
import { logger } from "../shared/logger.js";
import { fetchSupabaseTable, getSupabaseAdmin } from "../shared/supabase-admin.js";
import { updateWatermark } from "../shared/watermark.js";
import { ClienteInativo, listar, type Unidade } from "./omie.js";

type Json = Record<string, any>;
const WORKFLOW = "etl_bn_omie";
const UNIDADES: Unidade[] = ["RJ", "ES", "MG", "SP"];
const SENTINELA = "00000000-0000-0000-0000-000000000000";
const RAIZ_BN = "38232136"; // transferência entre as próprias filiais não é venda

const SKU_BN = /^(01|601)\d{5}/; // fora: Widi Care (4/6 dígitos) e Dbella (PF/PP), que a empresa só distribuía
const CFOP_VENDA = /^[56]\.?(10[1-9]|11\d|12[023]|40[1-5])$/;
const CFOP_BONIF = /^[56]\.?91[01]$/;
const CFOP_DEVOL = /^[12]\.?(20[1-4]|41[01])$/;

const digitos = (v: unknown) => String(v ?? "").replace(/\D/g, "");
const num = (v: unknown) => Number(v) || 0;
const cent = (v: number) => Math.round(v * 100) / 100;
const br = (iso: string) => iso.split("-").reverse().join("/");
/** "dd/mm/aaaa" → YYYYMMDD. Antes de 2025 vira null: dim_data começa em 20250101 (FK). */
const dataId = (d: unknown) => {
  const m = String(d ?? "").match(/^(\d\d)\/(\d\d)\/(\d{4})$/);
  return m && m[3] >= "2025" ? Number(m[3] + m[2] + m[1]) : null;
};

function janela() {
  const hoje = new Date(Date.now() - 3 * 3600_000).toISOString().slice(0, 10); // BRT
  const [a, m] = hoje.split("-").map(Number);
  const padrao = new Date(Date.UTC(a, m - 2, 1)).toISOString().slice(0, 10);
  const fim = process.env.BN_FIM || hoje;
  // Recarga de período passado não lê nem apaga pedido em aberto.
  return { ini: process.env.BN_INICIO || padrao, fim, comAbertos: fim >= hoje };
}

const NF = ["produtos/nfconsultar/", "ListarNF", "nfCadastro"] as const;
const PEDIDO = ["produtos/pedido/", "ListarPedidos", "pedido_venda_produto"] as const;

async function clientesPorCodigo(u: Unidade, codigos: number[]): Promise<Json[]> {
  const out: Json[] = [];
  for (let i = 0; i < codigos.length; i += 50) {
    out.push(...(await listar(u, "geral/clientes/", "ListarClientes", "clientes_cadastro", {
      apenas_importado_api: "N",
      clientesPorCodigo: codigos.slice(i, i + 50).map((c) => ({ codigo_cliente_omie: c })),
    })));
  }
  return out;
}

async function extrair(u: Unidade, ini: string, fim: string, comAbertos: boolean, cnpjsConhecidos: string[]) {
  const periodo = { tpAmb: "1", cDetalhesPedido: "S", dEmiInicial: br(ini), dEmiFinal: br(fim) };
  const pedidos = await listar(u, ...PEDIDO, {
    apenas_importado_api: "N", apenas_resumo: "S", data_faturamento_de: br(ini), data_faturamento_ate: br(fim),
  });
  const vendedores = await listar(u, "geral/vendedores/", "ListarVendedores", "cadastro", { apenas_importado_api: "N" });
  const abertos = !comAbertos ? [] : (await listar(u, ...PEDIDO, {
    apenas_importado_api: "N", filtrar_apenas_inclusao: "S",
    filtrar_por_data_de: br(new Date(Date.now() - 60 * 86400_000).toISOString().slice(0, 10)), filtrar_por_data_ate: br(fim),
  })).filter((p) => p.infoCadastro?.faturado !== "S" && p.infoCadastro?.cancelado !== "S"
    && ["10", "20", "50"].includes(String(p.cabecalho?.etapa)));

  let nfs: Json[];
  let inativos = 0;
  if (u !== "SP") {
    nfs = [...(await listar(u, ...NF, { ...periodo, tpNF: "1" })), ...(await listar(u, ...NF, { ...periodo, tpNF: "0" }))];
  } else {
    // SP tem ~90 mil notas/ano de varejo (série 2, sem pedido). O atacado sai dos pedidos: busca nota só
    // dos clientes que compraram por pedido nesta janela ou em cargas anteriores (a devolução vem depois).
    const codigos = [...new Set(pedidos.map((p) => Number(p.cabecalho.codigo_cliente)))];
    const cnpjs = new Set(cnpjsConhecidos);
    for (const c of await clientesPorCodigo(u, codigos)) {
      const d = digitos(c.cnpj_cpf);
      if (d.length === 14 && !d.startsWith(RAIZ_BN)) cnpjs.add(d);
    }
    nfs = [];
    for (const cnpj_cpf of cnpjs) {
      try {
        for (const tpNF of ["1", "0"]) nfs.push(...(await listar(u, ...NF, { ...periodo, tpNF, cnpj_cpf })));
      } catch (e) {
        if (!(e instanceof ClienteInativo)) throw e;
        // 10 erros seguidos bloqueiam a chave por 30 min
        if (++inativos >= 8) throw new Error("SP: clientes inativos demais, parando antes do bloqueio da chave");
      }
    }
    // Venda de cliente inativo: a API recusa filtrar por ele, então busca o dia do pedido.
    const achados = new Set(nfs.map((f) => Number(f.compl?.nIdPedido)));
    const faltam = pedidos.filter((p) => p.infoCadastro?.cancelado !== "S" && !achados.has(Number(p.cabecalho.codigo_pedido)));
    const ids = new Set(faltam.map((p) => Number(p.cabecalho.codigo_pedido)));
    for (const dia of new Set(faltam.map((p) => String(p.infoCadastro?.dFat)).filter((d) => dataId(d)))) {
      const doDia = await listar(u, ...NF, { tpAmb: "1", cDetalhesPedido: "S", tpNF: "1", dEmiInicial: dia, dEmiFinal: dia });
      nfs.push(...doDia.filter((f) => ids.has(Number(f.compl?.nIdPedido))));
    }
    nfs = nfs.filter((f) => f.ide?.tpNF === "0" || Number(f.compl?.nIdPedido) > 0);
  }

  const codigos = new Set<number>(abertos.map((p) => Number(p.cabecalho.codigo_cliente)));
  for (const f of nfs) if (digitos(f.nfDestInt?.cnpj_cpf).length === 14) codigos.add(Number(f.nfDestInt.nCodCli));
  const clientes = await clientesPorCodigo(u, [...codigos].filter(Boolean));
  const produtos = await listar(u, "geral/produtos/", "ListarProdutos", "produto_servico_cadastro", {
    apenas_importado_api: "N", filtrar_apenas_omiepdv: "N",
  });
  logger.info(`BN ${u}: ${nfs.length} notas, ${pedidos.length} pedidos faturados, ${abertos.length} em aberto, ${clientes.length} clientes` +
    (inativos ? `, ${inativos} clientes inativos sem consulta de devolução` : ""));
  return { u, nfs, pedidos, abertos, vendedores, clientes, produtos };
}
type Extraido = Awaited<ReturnType<typeof extrair>>;

const ehRede = (c: Json) => (c.tags ?? []).some((t: Json) => /^beleza natural$/i.test(String(t.tag).trim()))
  || /^\s*(franquia|cor brasil)\b/i.test(String(c.nome_fantasia ?? ""))
  || /^\s*cor brasil\b/i.test(String(c.razao_social ?? ""));

function montar(e: Extraido, filialId: string, cargaId: string, rede: Set<string>) {
  const cadastro = new Map(e.clientes.map((c) => [Number(c.codigo_cliente_omie), c]));
  const nomeVend = new Map(e.vendedores.map((v) => [Number(v.codigo), String(v.nome).trim()]));
  const vendDoPedido = new Map(e.pedidos.map((p) => [Number(p.cabecalho.codigo_pedido), nomeVend.get(Number(p.informacoes_adicionais?.codVend))]));
  const linhas = new Map<string, Json>();
  let pessoaFisica = 0;

  const base = (cnpj: string, uf: unknown) => ({
    filial_id: filialId, cliente_id: cnpj, canal_bn: rede.has(cnpj) ? "Rede" : "B2B",
    uf_id: /^[A-Z]{2}$/.test(String(uf)) && uf !== "EX" ? uf : null, carga_id: cargaId, carregado_em: new Date().toISOString(),
  });
  const add = (l: Json) => linhas.set(`${l.omie_doc_id}|${l.item_sequencia}`, l);

  for (const f of e.nfs) {
    const doc = digitos(f.nfDestInt?.cnpj_cpf);
    if (f.ide.dCan || f.ide.cDeneg === "S" || f.ide.dInut || doc.startsWith(RAIZ_BN)) continue;
    const saida = f.ide.tpNF === "1";
    (f.det ?? []).forEach((d: Json, i: number) => {
      const p = d.prod;
      const sku = String(p.cProd ?? "").trim();
      const tipo = saida
        ? f.ide.finNFe !== "1" ? null : CFOP_VENDA.test(p.CFOP) ? "Venda" : CFOP_BONIF.test(p.CFOP) ? "Bonificacao" : null
        : CFOP_DEVOL.test(p.CFOP) ? "Devolucao" : null;
      if (!tipo || !SKU_BN.test(sku) || num(p.qCom) === 0) return;
      const total = cent(num(p.vProd) - num(p.vDesc));
      if (doc.length !== 14) { pessoaFisica += total; return; }
      const data = dataId(f.ide.dEmi);
      add({
        ...base(doc, cadastro.get(Number(f.nfDestInt.nCodCli))?.estado),
        omie_doc_id: Number(f.compl.nIdNF), item_sequencia: i + 1,
        // devolução pode ter nota do cliente, com número que repete entre emissores: usa o id do Omie
        pedido_id: saida ? String(f.pedido?.cNumPedido || Number(f.ide.nNF)) : `D${f.compl.nIdNF}`,
        nf_numero: String(Number(f.ide.nNF)), nf_chave: f.compl.cChaveNFe || null,
        data_pedido_id: dataId(f.pedido?.dIncPedido) ?? data, data_faturamento_id: data,
        vendedor_omie: vendDoPedido.get(Number(f.compl.nIdPedido)) ?? null,
        produto_id: sku, tipo_operacao: tipo, status: "Faturado", cfop: p.CFOP,
        quantidade: num(p.qCom), valor_unitario: num(p.vUnCom), valor_total: total,
        valor_desconto: num(p.vDesc), valor_frete: num(p.vFrete),
      });
    });
  }

  for (const p of e.abertos) {
    const c = cadastro.get(Number(p.cabecalho.codigo_cliente));
    const doc = digitos(c?.cnpj_cpf);
    if (doc.length !== 14 || doc.startsWith(RAIZ_BN)) continue;
    (p.det ?? []).forEach((d: Json, i: number) => {
      const q = d.produto;
      const sku = String(q.codigo ?? "").trim();
      const tipo = CFOP_VENDA.test(q.cfop) ? "Venda" : CFOP_BONIF.test(q.cfop) ? "Bonificacao" : null;
      if (!tipo || !SKU_BN.test(sku) || num(q.quantidade) === 0) return;
      add({
        ...base(doc, c?.estado),
        omie_doc_id: -Number(p.cabecalho.codigo_pedido), item_sequencia: i + 1,
        pedido_id: String(p.cabecalho.numero_pedido), nf_numero: null, nf_chave: null,
        data_pedido_id: dataId(p.infoCadastro?.dInc), data_faturamento_id: null,
        vendedor_omie: nomeVend.get(Number(p.informacoes_adicionais?.codVend)) ?? null,
        produto_id: sku, tipo_operacao: tipo, cfop: q.cfop,
        status: String(p.cabecalho.etapa) === "50" ? "Aguardando Faturamento" : "Em aberto",
        quantidade: num(q.quantidade), valor_unitario: num(q.valor_unitario), valor_total: cent(num(q.valor_total)),
        valor_desconto: num(q.valor_desconto), valor_frete: 0,
      });
    });
  }
  if (pessoaFisica) logger.info(`BN ${e.u}: R$ ${pessoaFisica.toFixed(2)} em notas sem CNPJ ficaram fora`);
  return [...linhas.values()];
}

async function gravar(tabela: string, linhas: Json[], opts: { onConflict: string; ignoreDuplicates?: boolean }) {
  const sb = getSupabaseAdmin();
  for (let i = 0; i < linhas.length; i += 500) {
    const { error } = await sb.from(tabela).upsert(linhas.slice(i, i + 500), opts);
    if (error) throw new Error(`${tabela}: ${error.message}`);
  }
}

/** Cadastra só o que falta: quem já existe na Torre nunca é sobrescrito. */
async function cadastrar(lotes: Extraido[], linhas: Json[]) {
  const usados = new Set(linhas.map((l) => l.cliente_id));
  const clientes = new Map<string, Json>();
  const nomeNota = new Map<string, string>();
  for (const e of lotes) {
    for (const f of e.nfs) {
      nomeNota.set(digitos(f.nfDestInt?.cnpj_cpf), String(f.nfDestInt?.cRazao ?? ""));
    }
    for (const c of e.clientes) {
      const cnpj = digitos(c.cnpj_cpf);
      if (!usados.has(cnpj) || clientes.has(cnpj)) continue;
      const uf = String(c.estado ?? "").toUpperCase();
      clientes.set(cnpj, {
        cnpj, nome_cliente: String(c.razao_social || c.nome_fantasia).trim().toUpperCase(),
        cidade: String(c.cidade ?? "").replace(/\s*\([A-Z]{2}\)\s*$/, "").trim().toUpperCase() || null,
        uf_id: /^[A-Z]{2}$/.test(uf) && uf !== "EX" ? uf : null,
        endereco: [c.endereco, c.endereco_numero].filter(Boolean).join(", ") || null,
        bairro: c.bairro || null, cep: digitos(c.cep) || null, vendedor_id: SENTINELA, ativo: true,
      });
    }
  }
  for (const cnpj of usados) {
    if (!clientes.has(cnpj)) clientes.set(cnpj, {
      cnpj, nome_cliente: (nomeNota.get(cnpj) || cnpj).trim().toUpperCase(), cidade: null, uf_id: null,
      endereco: null, bairro: null, cep: null, vendedor_id: SENTINELA, ativo: true,
    });
  }

  const produtos = new Map<string, Json>();
  const produto = (sku: string, nome: string, p: Json = {}) => ({
    sku, nome: nome.trim(), marca_id: "BN", linha: p.descricao_familia || null, ean: digitos(p.ean) || null,
    ncm: p.ncm || null, cest: p.cest || null, unidade: p.unidade || null,
    peso_liquido: num(p.peso_liq) || null, peso_bruto: num(p.peso_bruto) || null,
    ativo: false, // fora das galerias até publicar; fn_bn_publicar ativa os que vendem
  });
  for (const e of lotes) for (const p of e.produtos) {
    const sku = String(p.codigo ?? "").trim();
    if (SKU_BN.test(sku) && !produtos.has(sku)) produtos.set(sku, produto(sku, String(p.descricao), p));
  }
  for (const e of lotes) for (const f of e.nfs) for (const d of f.det ?? []) {
    const sku = String(d.prod.cProd ?? "").trim();
    if (SKU_BN.test(sku) && !produtos.has(sku)) produtos.set(sku, produto(sku, String(d.prod.xProd)));
  }

  const ja = new Set((await fetchSupabaseTable("dim_cliente")).map((c) => String(c.cnpj).trim()));
  const jaProd = new Set((await fetchSupabaseTable("dim_produto")).map((p) => String(p.sku).trim()));
  const novosCli = [...clientes.values()].filter((c) => !ja.has(c.cnpj));
  const novosProd = [...produtos.values()].filter((p) => !jaProd.has(p.sku));
  await gravar("dim_cliente", novosCli, { onConflict: "cnpj", ignoreDuplicates: true });
  await gravar("dim_produto", novosProd, { onConflict: "sku", ignoreDuplicates: true });
  logger.info(`BN cadastro: ${novosCli.length} clientes e ${novosProd.length} produtos novos`);
}

/** Remove o que sumiu da origem (nota cancelada, pedido que faturou). Queda grande = leitura truncada: aborta. */
async function limpar(filialId: string, u: Unidade, cargaId: string, ini: string, fim: string, comAbertos: boolean, novas: number) {
  const sb = getSupabaseAdmin();
  const de = Number(ini.replace(/-/g, "")), ate = Number(fim.replace(/-/g, ""));
  const velhas = await sb.from("bn_fato_pedidos").select("*", { count: "exact", head: true })
    .eq("filial_id", filialId).neq("carga_id", cargaId).gte("data_faturamento_id", de).lte("data_faturamento_id", ate);
  if (velhas.error) throw new Error(velhas.error.message);
  if ((velhas.count ?? 0) > 50 && (velhas.count ?? 0) > novas * 0.3) {
    throw new Error(`BN ${u}: ${velhas.count} linhas sumiriam contra ${novas} lidas. Nada removido.`);
  }
  const a = await sb.from("bn_fato_pedidos").delete().eq("filial_id", filialId).neq("carga_id", cargaId)
    .gte("data_faturamento_id", de).lte("data_faturamento_id", ate);
  if (a.error) throw new Error(a.error.message);
  if (comAbertos) {
    const b = await sb.from("bn_fato_pedidos").delete().eq("filial_id", filialId).neq("carga_id", cargaId).is("data_faturamento_id", null);
    if (b.error) throw new Error(b.error.message);
  }
  if (velhas.count) logger.info(`BN ${u}: ${velhas.count} linhas removidas (sumiram da origem)`);
}

async function main() {
  const { ini, fim, comAbertos } = janela();
  logger.info(`BN Omie: emissão de ${ini} a ${fim}`);
  await updateWatermark(WORKFLOW, { status: "running" });
  try {
    const sb = getSupabaseAdmin();
    const { data: fil, error } = await sb.from("dim_filial").select("id, erp_origem").like("erp_origem", "BN-%");
    if (error) throw new Error(error.message);
    const filial = new Map((fil ?? []).map((f) => [String(f.erp_origem).slice(3) as Unidade, String(f.id)]));

    const conhecidosSP = new Set<string>();
    for (let de = 0; ; de += 1000) {
      const { data, error: err } = await sb.from("bn_fato_pedidos").select("cliente_id")
        .eq("filial_id", filial.get("SP")!).order("omie_doc_id").order("item_sequencia").range(de, de + 999);
      if (err) throw new Error(err.message);
      for (const r of data ?? []) conhecidosSP.add(String(r.cliente_id));
      if ((data ?? []).length < 1000) break;
    }

    const lotes = await Promise.all(UNIDADES.map((u) => extrair(u, ini, fim, comAbertos, u === "SP" ? [...conhecidosSP] : [])));
    const rede = new Set(lotes.flatMap((e) => e.clientes.filter(ehRede).map((c) => digitos(c.cnpj_cpf))));
    const cargaId = randomUUID();
    const porUnidade = lotes.map((e) => ({ u: e.u, linhas: montar(e, filial.get(e.u)!, cargaId, rede) }));
    const todas = porUnidade.flatMap((x) => x.linhas);
    if (todas.length === 0) throw new Error("nenhuma linha extraída do Omie");

    await cadastrar(lotes, todas);
    for (const { u, linhas } of porUnidade) {
      await gravar("bn_fato_pedidos", linhas, { onConflict: "filial_id,omie_doc_id,item_sequencia" });
      await limpar(filial.get(u)!, u, cargaId, ini, fim, comAbertos, linhas.filter((l) => l.data_faturamento_id).length);
    }

    const pub = await sb.rpc("fn_bn_publicar");
    if (pub.error) throw new Error(`fn_bn_publicar: ${pub.error.message}`);
    logger.info(`BN: ${todas.length} linhas carregadas`, { publicacao: pub.data });
    await updateWatermark(WORKFLOW, { status: "success", rowsProcessed: todas.length });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    logger.error("BN Omie falhou", { error: msg });
    await updateWatermark(WORKFLOW, { status: "error", errorMessage: msg });
    process.exit(1);
  }
}

main();
