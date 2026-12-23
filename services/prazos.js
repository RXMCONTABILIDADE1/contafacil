// services/prazos.js — Regra única das obrigações: quais são geradas para cada cliente,
// em que dia vencem e o que acontece quando o vencimento cai em fim de semana ou feriado.
// Usada pelo cadastro do cliente, por "Gerar obrigações", pela correção das tarefas antigas
// e pela tela de referência "Obrigações". Mudou uma regra? Muda só aqui.

const pad = n => String(n).padStart(2, '0');
const iso = (a, m, d) => `${a}-${pad(m)}-${pad(d)}`;

// "Hoje" no fuso de Brasília (o servidor do Render roda em UTC)
function hojeBR() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
}
function horaBR() {
  return Number(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo', hour: '2-digit', hour12: false })) % 24;
}

// ---------- Feriados nacionais e bancários ----------
function pascoa(ano) { // algoritmo de Meeus/Jones/Butcher
  const a = ano % 19, b = Math.floor(ano / 100), c = ano % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const mes = Math.floor((h + l - 7 * m + 114) / 31), dia = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(ano, mes - 1, dia));
}
const cacheFeriados = {};
function feriados(ano) {
  if (cacheFeriados[ano]) return cacheFeriados[ano];
  const p = pascoa(ano);
  const desloca = n => { const d = new Date(p); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  const lista = new Map([
    [iso(ano, 1, 1), 'Confraternização Universal'],
    [desloca(-48), 'Carnaval (segunda)'],
    [desloca(-47), 'Carnaval (terça)'],
    [desloca(-2), 'Sexta-feira Santa'],
    [iso(ano, 4, 21), 'Tiradentes'],
    [iso(ano, 5, 1), 'Dia do Trabalho'],
    [iso(ano, 9, 7), 'Independência'],
    [iso(ano, 10, 12), 'Nossa Senhora Aparecida'],
    [iso(ano, 11, 2), 'Finados'],
    [iso(ano, 11, 15), 'Proclamação da República'],
    [iso(ano, 11, 20), 'Consciência Negra'],
    [iso(ano, 12, 25), 'Natal'],
  ]);
  cacheFeriados[ano] = lista;
  return lista;
}
function diaSemana(s) { const [a, m, d] = s.split('-').map(Number); return new Date(Date.UTC(a, m - 1, d)).getUTCDay(); }
function somaDias(s, n) { const [a, m, d] = s.split('-').map(Number); const x = new Date(Date.UTC(a, m - 1, d + n)); return x.toISOString().slice(0, 10); }
function ehFeriado(s) { return feriados(Number(s.slice(0, 4))).has(s); }
function ehDiaUtil(s, contaSabado = false) {
  const ds = diaSemana(s);
  if (ds === 0 || (ds === 6 && !contaSabado)) return false;
  return !ehFeriado(s);
}
// Vencimento que cai em dia não útil: 'prorroga' (vai para o próximo dia útil), 'antecipa' (volta para o anterior) ou 'mantem'
function ajustar(s, regra) {
  if (regra === 'mantem' || ehDiaUtil(s)) return s;
  const passo = regra === 'antecipa' ? -1 : 1;
  let d = s;
  do { d = somaDias(d, passo); } while (!ehDiaUtil(d));
  return d;
}
function ultimoDia(a, m) { return new Date(Date.UTC(a, m, 0)).getUTCDate(); }
function ultimoDiaUtil(a, m) {
  let d = iso(a, m, ultimoDia(a, m));
  while (!ehDiaUtil(d)) d = somaDias(d, -1);
  return d;
}
function nEsimoDiaUtil(a, m, n, contaSabado = false) {
  let d = iso(a, m, 1), cont = ehDiaUtil(d, contaSabado) ? 1 : 0;
  while (cont < n) { d = somaDias(d, 1); if (ehDiaUtil(d, contaSabado)) cont++; }
  return d;
}
// Mês de referência deslocado: (11/2026, +1) -> 12/2026; (12/2026, +1) -> 01/2027
function mesMais(mes, ano, n) { const t = ano * 12 + (mes - 1) + n; return { m: (t % 12) + 1, a: Math.floor(t / 12) }; }
function diaDoMes(mes, ano, n, dia, regra) {
  const { m, a } = mesMais(mes, ano, n);
  return ajustar(iso(a, m, Math.min(dia, ultimoDia(a, m))), regra);
}

// ---------- As regras ----------
// Cada regra: quem tem (função sobre o cliente e a competência), nome e vencimento.
// mes/ano = COMPETÊNCIA (mês trabalhado). Os prazos contam a partir dela.
const ehLucro = c => c.regime === 'Lucro Presumido' || c.regime === 'Lucro Real';
const temFolha = c => !!(Number(c.tem_folha) || c.folha === true);
const ate2026 = (mes, ano) => ano <= 2026; // PIS/Cofins e EFD-Contribuições acabam com a CBS (jan/2027)

const REGRAS = [
  // MEI
  { nome: 'DAS-MEI', grupo: 'mei', quem: c => c.regime === 'MEI',
    venc: (m, a) => diaDoMes(m, a, 1, 20, 'prorroga'), texto: 'Dia 20 do mês seguinte (fim de semana/feriado: próximo dia útil)' },
  { nome: (m, a) => `DASN-SIMEI (ano-base ${a - 1})`, base: 'DASN-SIMEI', grupo: 'mei', anual: 4, quem: c => c.regime === 'MEI',
    venc: (m, a) => ajustar(iso(a, 5, 31), 'antecipa'), texto: 'Anual: 31 de maio (gerada junto com a competência de abril)' },

  // Simples Nacional
  { nome: 'DAS — Guia Simples Nacional', grupo: 'sn', quem: c => c.regime === 'Simples Nacional',
    venc: (m, a) => diaDoMes(m, a, 1, 20, 'prorroga'), texto: 'Dia 20 do mês seguinte (próximo dia útil se cair em fim de semana/feriado)' },
  { nome: 'PGDAS-D', grupo: 'sn', quem: c => c.regime === 'Simples Nacional',
    venc: (m, a) => diaDoMes(m, a, 1, 20, 'prorroga'), texto: 'Dia 20 do mês seguinte, junto com o DAS' },
  { nome: (m, a) => `DEFIS (ano-base ${a - 1})`, base: 'DEFIS', grupo: 'sn', anual: 2, quem: c => c.regime === 'Simples Nacional',
    venc: (m, a) => ajustar(iso(a, 3, 31), 'antecipa'), texto: 'Anual: 31 de março (gerada junto com a competência de fevereiro)' },

  // Lucro Presumido / Real / Associação
  { nome: 'DCTFWeb', grupo: 'lp', quem: c => ehLucro(c) || c.regime === 'Associação' || temFolha(c),
    venc: (m, a) => { const { m: mm, a: aa } = mesMais(m, a, 1); return ultimoDiaUtil(aa, mm); },
    texto: 'Último dia útil do mês seguinte (substituiu a DCTF mensal desde 01/2025)' },
  { nome: 'DARF PIS/COFINS', grupo: 'lp', quem: (c, m, a) => ehLucro(c) && ate2026(m, a),
    venc: (m, a) => diaDoMes(m, a, 1, 25, 'antecipa'), texto: 'Dia 25 do mês seguinte (dia útil anterior se não houver expediente) · até a competência 12/2026' },
  { nome: 'IRPJ/CSLL trimestral', grupo: 'lp', quem: (c, m) => c.regime === 'Lucro Presumido' && m % 3 === 0,
    venc: (m, a) => { const { m: mm, a: aa } = mesMais(m, a, 1); return ultimoDiaUtil(aa, mm); },
    texto: 'Presumido: trimestral, último dia útil de abril, julho, outubro e janeiro' },
  { nome: 'IRPJ/CSLL — Estimativa', grupo: 'lp', quem: c => c.regime === 'Lucro Real',
    venc: (m, a) => { const { m: mm, a: aa } = mesMais(m, a, 1); return ultimoDiaUtil(aa, mm); },
    texto: 'Lucro Real (estimativa mensal): último dia útil do mês seguinte' },
  { nome: 'EFD-Contribuições', grupo: 'lp', quem: (c, m, a) => ehLucro(c) && ate2026(m, a),
    venc: (m, a) => { const { m: mm, a: aa } = mesMais(m, a, 2); return nEsimoDiaUtil(aa, mm, 10); },
    texto: '10º dia útil do segundo mês seguinte · até a competência 12/2026' },
  { nome: (m, a) => `ECD (ano-base ${a - 1})`, base: 'ECD', grupo: 'lp', anual: 5, quem: c => ehLucro(c),
    venc: (m, a) => ultimoDiaUtil(a, 6), texto: 'Anual: último dia útil de junho (gerada junto com a competência de maio)' },
  { nome: (m, a) => `ECF (ano-base ${a - 1})`, base: 'ECF', grupo: 'lp', anual: 6, quem: c => ehLucro(c) || c.regime === 'Associação',
    venc: (m, a) => ultimoDiaUtil(a, 7), texto: 'Anual: último dia útil de julho (gerada junto com a competência de junho)' },

  // Folha (cliente com funcionário)
  { nome: 'Folha de Pagamento', grupo: 'folha', quem: c => temFolha(c),
    venc: (m, a) => { const { m: mm, a: aa } = mesMais(m, a, 1); return nEsimoDiaUtil(aa, mm, 5, true); },
    texto: 'Salário até o 5º dia útil do mês seguinte (sábado conta como dia útil)' },
  { nome: 'e-Social', grupo: 'folha', quem: c => temFolha(c),
    venc: (m, a) => diaDoMes(m, a, 1, 15, 'antecipa'), texto: 'Fechamento dos eventos periódicos: dia 15 do mês seguinte (antecipa)' },
  { nome: 'FGTS Digital (GFD)', grupo: 'folha', quem: c => temFolha(c),
    venc: (m, a) => diaDoMes(m, a, 1, 20, 'antecipa'), texto: 'Dia 20 do mês seguinte; se não for dia útil, antecipa' },
  { nome: 'DARF DCTFWeb (INSS/IRRF)', grupo: 'folha', quem: c => temFolha(c),
    venc: (m, a) => diaDoMes(m, a, 1, 20, 'antecipa'), texto: 'INSS e IRRF da folha: dia 20 do mês seguinte; se não for dia útil, antecipa' },
];

const nomeDe = (r, m, a) => typeof r.nome === 'function' ? r.nome(m, a) : r.nome;

// Lista de obrigações {nome, venc} de um cliente numa competência
function obrigacoesDoCliente(cliente, mes, ano) {
  mes = Number(mes); ano = Number(ano);
  const out = [];
  for (const r of REGRAS) {
    if (r.anual && r.anual !== mes) continue;
    if (!r.quem(cliente, mes, ano)) continue;
    const nome = nomeDe(r, mes, ano);
    if (out.some(o => o.nome === nome)) continue;
    out.push({ nome, venc: r.venc(mes, ano) });
  }
  return out;
}

// Vencimento correto de uma tarefa já existente (pelo nome e competência). null = regra desconhecida.
function vencimentoPorNome(nome, competencia) {
  const mm = /^(\d{2})\/(\d{4})$/.exec(String(competencia || ''));
  if (!mm) return null;
  const mes = Number(mm[1]), ano = Number(mm[2]);
  for (const r of REGRAS) {
    if (nomeDe(r, mes, ano) === nome) return r.venc(mes, ano);
  }
  return null;
}

// Para a tela "Obrigações" (referência)
function referencia() {
  const grupos = { sn: [], lp: [], ambos: [] };
  const destino = { mei: 'sn', sn: 'sn', lp: 'lp', folha: 'ambos' };
  const desc = {
    'DAS-MEI': 'MEI · guia mensal', 'DASN-SIMEI': 'MEI · declaração anual', 'DAS — Guia Simples Nacional': 'Simples · guia mensal',
    'PGDAS-D': 'Simples · apuração mensal', 'DEFIS': 'Simples · declaração anual', 'DCTFWeb': 'LP, LR, associação e quem tem folha',
    'DARF PIS/COFINS': 'Lucro Presumido e Real', 'IRPJ/CSLL trimestral': 'Lucro Presumido', 'IRPJ/CSLL — Estimativa': 'Lucro Real',
    'EFD-Contribuições': 'Lucro Presumido e Real', 'ECD': 'Escrituração contábil digital', 'ECF': 'Escrituração contábil fiscal',
    'Folha de Pagamento': 'Pagamento dos salários', 'e-Social': 'Eventos periódicos da folha', 'FGTS Digital (GFD)': 'Guia do FGTS Digital',
    'DARF DCTFWeb (INSS/IRRF)': 'Guia gerada pela DCTFWeb',
  };
  for (const r of REGRAS) {
    const n = r.base || r.nome;
    grupos[destino[r.grupo]].push({ n, d: desc[n] || '', p: r.texto });
  }
  return grupos;
}

// Nomes antigos -> novos (correção das tarefas já geradas)
const RENOMEAR = {
  'DCTF Mensal': 'DCTFWeb',
  'SPED Contribuições': 'EFD-Contribuições',
  'FGTS (GRF)': 'FGTS Digital (GFD)',
};

module.exports = {
  hojeBR, horaBR, feriados, ehDiaUtil, ajustar, ultimoDiaUtil, nEsimoDiaUtil, mesMais, somaDias,
  REGRAS, obrigacoesDoCliente, vencimentoPorNome, referencia, RENOMEAR,
};
