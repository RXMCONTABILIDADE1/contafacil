const { Pool } = require('pg');
const bcrypt = require('bcryptjs');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL && process.env.PGSSLMODE !== 'disable' ? { rejectUnauthorized: false } : false
});

async function run(sql, params = []) {
  let i = 0;
  const pgSql = sql.replace(/\?/g, () => `$${++i}`);
  const result = await pool.query(pgSql, params);
  return { lastID: result.rows[0]?.id, changes: result.rowCount, rows: result.rows };
}

async function get(sql, params = []) {
  let i = 0;
  const pgSql = sql.replace(/\?/g, () => `$${++i}`);
  const result = await pool.query(pgSql, params);
  return result.rows[0] || null;
}

async function all(sql, params = []) {
  let i = 0;
  const pgSql = sql.replace(/\?/g, () => `$${++i}`);
  const result = await pool.query(pgSql, params);
  return result.rows;
}

async function init() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS usuarios (
      id SERIAL PRIMARY KEY,
      nome TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      senha TEXT NOT NULL,
      criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS clientes (
      id SERIAL PRIMARY KEY,
      nome TEXT NOT NULL,
      cnpj TEXT,
      regime TEXT NOT NULL,
      situacao TEXT DEFAULT 'Ativa',
      segmento TEXT,
      responsavel TEXT,
      email TEXT,
      honorario REAL DEFAULT 0,
      ativo INTEGER DEFAULT 1,
      uf TEXT
    )
  `);
  await pool.query(`ALTER TABLE clientes ADD COLUMN IF NOT EXISTS uf TEXT`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS tarefas (
      id SERIAL PRIMARY KEY,
      nome TEXT NOT NULL,
      cliente_id INTEGER,
      regime TEXT NOT NULL,
      vencimento DATE NOT NULL,
      status TEXT NOT NULL DEFAULT 'Pendente',
      responsavel TEXT,
      observacoes TEXT,
      competencia TEXT,
      criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      atualizado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS notificacoes (
      id SERIAL PRIMARY KEY,
      titulo TEXT NOT NULL,
      mensagem TEXT,
      tipo TEXT DEFAULT 'alerta',
      lida INTEGER DEFAULT 0,
      tarefa_id INTEGER,
      criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS config_email (
      id INTEGER PRIMARY KEY DEFAULT 1,
      email_escritorio TEXT,
      dias_antecedencia INTEGER DEFAULT 5,
      frequencia TEXT DEFAULT 'Semanal',
      alerta_atraso INTEGER DEFAULT 1,
      copiar_cliente INTEGER DEFAULT 1,
      ativo INTEGER DEFAULT 1
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS financeiro (
      id SERIAL PRIMARY KEY,
      cliente_id INTEGER NOT NULL,
      mes_referencia TEXT NOT NULL,
      valor REAL NOT NULL,
      status TEXT DEFAULT 'Pendente',
      data_pagamento DATE,
      observacao TEXT,
      criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS agenda (
      id SERIAL PRIMARY KEY,
      titulo TEXT NOT NULL,
      descricao TEXT,
      data DATE NOT NULL,
      hora TEXT,
      tipo TEXT DEFAULT 'interno',
      cliente_id INTEGER,
      tarefa_id INTEGER,
      concluido INTEGER DEFAULT 0,
      prioridade TEXT DEFAULT 'normal',
      criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS certificados_digitais (
      id SERIAL PRIMARY KEY,
      cliente_id INTEGER NOT NULL UNIQUE REFERENCES clientes(id) ON DELETE CASCADE,
      pfx_encrypted TEXT NOT NULL,
      senha_encrypted TEXT NOT NULL,
      ultimo_nsu TEXT DEFAULT '0',
      ultima_sincronizacao TIMESTAMP,
      criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS notas_fiscais (
      id SERIAL PRIMARY KEY,
      cliente_id INTEGER NOT NULL REFERENCES clientes(id) ON DELETE CASCADE,
      chave TEXT UNIQUE NOT NULL,
      nsu TEXT,
      tipo TEXT,
      cnpj_emitente TEXT,
      nome_emitente TEXT,
      valor NUMERIC,
      data_emissao TIMESTAMP,
      situacao TEXT,
      criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // OPÇÕES ANUAIS (Simples Nacional + IBS/CBS)
  await pool.query(`ALTER TABLE clientes ADD COLUMN IF NOT EXISTS pre_cadastro INTEGER DEFAULT 0`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS opcoes_regime (
      id SERIAL PRIMARY KEY,
      cliente_id INTEGER NOT NULL REFERENCES clientes(id) ON DELETE CASCADE,
      ano INTEGER NOT NULL,
      simples_status TEXT NOT NULL DEFAULT 'nao_iniciada',
      pendencia TEXT,
      pendencia_orgao TEXT,
      ibs_cbs TEXT NOT NULL DEFAULT 'A definir',
      decisao TEXT NOT NULL DEFAULT 'A decidir',
      protocolo TEXT,
      incluido_em DATE NOT NULL DEFAULT CURRENT_DATE,
      atualizado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (cliente_id, ano)
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS opcoes_historico (
      id SERIAL PRIMARY KEY,
      opcao_id INTEGER NOT NULL REFERENCES opcoes_regime(id) ON DELETE CASCADE,
      descricao TEXT NOT NULL,
      criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // NUMERAÇÃO DE CLIENTES (Nº fixo, em ordem de cadastro)
  await pool.query(`CREATE SEQUENCE IF NOT EXISTS clientes_codigo_seq`);
  await pool.query(`ALTER TABLE clientes ADD COLUMN IF NOT EXISTS codigo INTEGER`);
  await pool.query(`SELECT setval('clientes_codigo_seq', (SELECT COALESCE(MAX(codigo),0) FROM clientes) + 1, false)`);
  const semCodigo = await pool.query(`SELECT id FROM clientes WHERE codigo IS NULL ORDER BY id`);
  for (const r of semCodigo.rows) await pool.query(`UPDATE clientes SET codigo = nextval('clientes_codigo_seq') WHERE id = $1`, [r.id]);
  await pool.query(`ALTER TABLE clientes ALTER COLUMN codigo SET DEFAULT nextval('clientes_codigo_seq')`);

  // COMPETÊNCIA RETROATIVA: a competência é o mês anterior ao vencimento (honorários continuam no mês atual).
  // Correção única das tarefas antigas que foram geradas com competência = mês do vencimento.
  await pool.query(`CREATE TABLE IF NOT EXISTS migracoes (nome TEXT PRIMARY KEY, feito_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
  const jaMigrou = await pool.query(`SELECT 1 FROM migracoes WHERE nome='competencia_retroativa'`);
  if (!jaMigrou.rows.length) {
    const r = await pool.query(`UPDATE tarefas SET competencia = to_char(vencimento - INTERVAL '1 month', 'MM/YYYY')
                                WHERE vencimento IS NOT NULL AND competencia = to_char(vencimento, 'MM/YYYY')`);
    await pool.query(`INSERT INTO migracoes (nome) VALUES ('competencia_retroativa') ON CONFLICT DO NOTHING`);
    console.log(`Competência retroativa: ${r.rowCount} tarefa(s) ajustada(s)`);
  }

  // RETIFICAÇÕES (entrega feita no prazo que ainda precisa ser retificada)
  for (const col of ['ret_status TEXT', 'ret_motivo TEXT', 'ret_prazo DATE', 'ret_feita_em DATE', 'ret_recibo TEXT', 'entrega_em DATE', 'entrega_recibo TEXT'])
    await pool.query(`ALTER TABLE tarefas ADD COLUMN IF NOT EXISTS ${col}`);

  // CCT — convenção coletiva da categoria de cada cliente com folha
  await pool.query(`
    CREATE TABLE IF NOT EXISTS cct_clientes (
      id SERIAL PRIMARY KEY,
      cliente_id INTEGER NOT NULL UNIQUE REFERENCES clientes(id) ON DELETE CASCADE,
      cnae TEXT,
      cnae_descricao TEXT,
      municipio TEXT,
      uf TEXT,
      categoria TEXT,
      sindicato_laboral TEXT,
      sindicato_laboral_cnpj TEXT,
      sindicato_patronal TEXT,
      registro_mte TEXT,
      vigencia_inicio DATE,
      vigencia_fim DATE,
      data_base TEXT,
      piso REAL,
      reajuste REAL,
      link TEXT,
      observacoes TEXT,
      consultado_em TIMESTAMP,
      atualizado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // SENHA DO FINANCEIRO
  await pool.query(`
    CREATE TABLE IF NOT EXISTS config_financeiro (
      id INTEGER PRIMARY KEY DEFAULT 1,
      senha_hash TEXT,
      atualizado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  const cfg = await get('SELECT id FROM config_email WHERE id=1');
  if (!cfg) await pool.query('INSERT INTO config_email (id) VALUES (1) ON CONFLICT DO NOTHING');

  // Usuário inicial: só é criado num banco novo, sem nenhum usuário. A senha vem de ADMIN_PASSWORD
  // (ou é a padrão, e o sistema mostra o aviso para trocar no primeiro acesso).
  const temUsuario = await get('SELECT COUNT(*)::int AS c FROM usuarios');
  if (!temUsuario || !temUsuario.c) {
    const hash = bcrypt.hashSync(process.env.ADMIN_PASSWORD || 'admin123', 10);
    await pool.query('INSERT INTO usuarios (nome,email,senha) VALUES ($1,$2,$3)', ['Administrador', process.env.ADMIN_EMAIL || 'admin@contafacil.com', hash]);
  }

  // ---- Portal do cliente, documentos e protocolo de entrega ----
  await pool.query(`ALTER TABLE clientes ADD COLUMN IF NOT EXISTS whatsapp TEXT`);
  // Funcionários (folha) e empresas de elevador: seguro de vida e comprovante para a Atlas
  const temColFolha = await pool.query(`SELECT 1 FROM information_schema.columns WHERE table_name='clientes' AND column_name='tem_folha'`);
  await pool.query(`ALTER TABLE clientes ADD COLUMN IF NOT EXISTS tem_folha INTEGER DEFAULT 0`);
  if (!temColFolha.rowCount) // primeira vez: marca quem já tinha obrigações de folha
    await pool.query(`UPDATE clientes c SET tem_folha=1 WHERE EXISTS (SELECT 1 FROM tarefas t WHERE t.cliente_id=c.id AND t.nome IN ('e-Social','Folha de Pagamento','FGTS (GRF)'))`);
  await pool.query(`ALTER TABLE clientes ADD COLUMN IF NOT EXISTS elevador INTEGER DEFAULT 0`);
  await pool.query(`ALTER TABLE clientes ADD COLUMN IF NOT EXISTS seguro_vida INTEGER DEFAULT 0`);
  await pool.query(`ALTER TABLE clientes ADD COLUMN IF NOT EXISTS comprovante_atlas INTEGER DEFAULT 0`);
  // Saúde e segurança do trabalho: PGR, PCMSO e ASO com validade
  await pool.query(`ALTER TABLE agenda ADD COLUMN IF NOT EXISTS cliente_avulso TEXT`);
  await pool.query(`ALTER TABLE agenda ADD COLUMN IF NOT EXISTS prazo DATE`);
  for (const d of ['pgr', 'pcmso', 'aso']) {
    await pool.query(`ALTER TABLE clientes ADD COLUMN IF NOT EXISTS ${d} INTEGER DEFAULT 0`);
    await pool.query(`ALTER TABLE clientes ADD COLUMN IF NOT EXISTS ${d}_validade DATE`);
  }
  await pool.query(`ALTER TABLE clientes ADD COLUMN IF NOT EXISTS portal_token TEXT`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS clientes_portal_token_idx ON clientes(portal_token) WHERE portal_token IS NOT NULL`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS documentos (
      id SERIAL PRIMARY KEY,
      cliente_id INTEGER NOT NULL REFERENCES clientes(id) ON DELETE CASCADE,
      tarefa_id INTEGER,
      nome TEXT NOT NULL,
      descricao TEXT,
      competencia TEXT,
      mime TEXT,
      tamanho INTEGER,
      conteudo BYTEA NOT NULL,
      publicado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      visualizado_em TIMESTAMP,
      confirmado_em TIMESTAMP,
      confirmado_ip TEXT,
      confirmado_ua TEXT
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS documentos_cliente_idx ON documentos(cliente_id)`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS documentos_log (
      id SERIAL PRIMARY KEY,
      documento_id INTEGER NOT NULL REFERENCES documentos(id) ON DELETE CASCADE,
      acao TEXT NOT NULL,
      ip TEXT,
      user_agent TEXT,
      criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // ---- Melhorias 12/2026: inativar cliente, status do e-mail, backup, índices, prazos ----
  await pool.query(`ALTER TABLE clientes ADD COLUMN IF NOT EXISTS inativado_em TIMESTAMP`);
  for (const col of ['ultimo_envio_em TIMESTAMP', 'ultimo_envio_ok INTEGER', 'ultimo_envio_msg TEXT'])
    await pool.query(`ALTER TABLE config_email ADD COLUMN IF NOT EXISTS ${col}`);
  await pool.query(`CREATE TABLE IF NOT EXISTS config_sistema (chave TEXT PRIMARY KEY, valor TEXT, atualizado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS tarefas_cliente_idx ON tarefas(cliente_id)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS tarefas_competencia_idx ON tarefas(competencia)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS tarefas_vencimento_idx ON tarefas(vencimento)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS tarefas_status_idx ON tarefas(status)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS financeiro_cliente_mes_idx ON financeiro(cliente_id, mes_referencia)`);
  try { await migrarPrazos(); } catch (e) { console.error('Correção de prazos:', e.message); }
  try { await removerDuplicatas(); } catch (e) { console.error('Duplicatas:', e.message); }
  await criarIndicesUnicos();

  console.log('Banco PostgreSQL inicializado');
}

// Impede tarefa repetida (mesmo cliente, obrigação e competência) e honorário repetido no mês.
// Se ainda houver repetidos o índice não é criado; o botão "Limpar tarefas duplicadas" resolve e tenta de novo.
async function criarIndicesUnicos() {
  const resultado = {};
  try {
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS tarefas_unica_idx ON tarefas(cliente_id, nome, competencia) WHERE competencia IS NOT NULL AND competencia <> ''`);
    resultado.tarefas = true;
  } catch (e) { resultado.tarefas = false; console.warn('Índice único de tarefas não criado:', e.message); }
  try {
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS financeiro_unico_idx ON financeiro(cliente_id, mes_referencia)`);
    resultado.financeiro = true;
  } catch (e) { resultado.financeiro = false; console.warn('Índice único do financeiro não criado:', e.message); }
  return resultado;
}

// Remove tarefas repetidas mantendo a melhor: concluída > com recibo > com documento > em andamento > a mais antiga.
// Só considera repetidas as que têm competência preenchida (tarefas avulsas de mesmo nome não são mexidas).
async function removerDuplicatas() {
  const r = await pool.query(`
    WITH ranq AS (
      SELECT t.id, ROW_NUMBER() OVER (
        PARTITION BY t.cliente_id, t.nome, t.competencia
        ORDER BY (t.status = 'Concluído') DESC,
                 (COALESCE(t.entrega_recibo,'') <> '' OR COALESCE(t.ret_recibo,'') <> '') DESC,
                 EXISTS (SELECT 1 FROM documentos d WHERE d.tarefa_id = t.id) DESC,
                 (t.status = 'Em andamento') DESC,
                 t.id ASC) AS pos
      FROM tarefas t
      WHERE t.competencia IS NOT NULL AND t.competencia <> '')
    DELETE FROM tarefas WHERE id IN (SELECT id FROM ranq WHERE pos > 1)`);
  // Honorário repetido no mesmo mês: mantém o pago (ou o mais antigo)
  const f = await pool.query(`
    WITH ranq AS (
      SELECT id, ROW_NUMBER() OVER (PARTITION BY cliente_id, mes_referencia ORDER BY (status = 'Pago') DESC, id ASC) AS pos
      FROM financeiro)
    DELETE FROM financeiro WHERE id IN (SELECT id FROM ranq WHERE pos > 1)`);
  if (r.rowCount || f.rowCount) console.log(`Duplicatas removidas: ${r.rowCount} tarefa(s), ${f.rowCount} honorário(s)`);
  return { tarefas: r.rowCount, financeiro: f.rowCount };
}

// Correção única das tarefas já geradas com as regras antigas (DCTF mensal, DASN-SIMEI todo mês,
// IRPJ/CSLL mensal no Presumido, prazos sem dia útil). Só mexe no que NÃO foi concluído.
async function migrarPrazos() {
  const NOME = 'prazos_2026_12';
  const ja = await pool.query(`SELECT 1 FROM migracoes WHERE nome=$1`, [NOME]);
  if (ja.rows.length) return;
  const { RENOMEAR, vencimentoPorNome } = require('../services/prazos');
  const log = [];
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // 1) Nomes antigos -> novos (se já existir a nova para a mesma competência, a antiga pendente sai)
    for (const [antigo, novo] of Object.entries(RENOMEAR)) {
      const ren = await client.query(`UPDATE tarefas t SET nome=$2 WHERE t.nome=$1 AND NOT EXISTS (
          SELECT 1 FROM tarefas x WHERE x.cliente_id=t.cliente_id AND x.nome=$2 AND COALESCE(x.competencia,'')=COALESCE(t.competencia,''))`, [antigo, novo]);
      const del = await client.query(`DELETE FROM tarefas WHERE nome=$1 AND status<>'Concluído'`, [antigo]);
      if (ren.rowCount || del.rowCount) log.push(`${antigo} → ${novo}: ${ren.rowCount} renomeada(s)${del.rowCount ? `, ${del.rowCount} repetida(s) removida(s)` : ''}`);
    }
    // 2) DASN-SIMEI gerada todo mês (é anual): sai a pendente
    const dasn = await client.query(`DELETE FROM tarefas WHERE nome='DASN-SIMEI' AND status<>'Concluído' AND competencia ~ '^[0-9]{2}/[0-9]{4}$'`);
    if (dasn.rowCount) log.push(`DASN-SIMEI mensal removida: ${dasn.rowCount} (agora é gerada uma vez por ano, vence em 31/05)`);
    // 3) IRPJ/CSLL do Presumido é trimestral: fica só nos meses 03, 06, 09 e 12
    const irDel = await client.query(`DELETE FROM tarefas t USING clientes c WHERE c.id=t.cliente_id AND c.regime='Lucro Presumido'
        AND t.nome='IRPJ/CSLL — Estimativa' AND t.status<>'Concluído' AND substring(t.competencia,1,2) NOT IN ('03','06','09','12')`);
    const irRen = await client.query(`UPDATE tarefas t SET nome='IRPJ/CSLL trimestral' FROM clientes c WHERE c.id=t.cliente_id AND c.regime='Lucro Presumido'
        AND t.nome='IRPJ/CSLL — Estimativa' AND t.status<>'Concluído' AND NOT EXISTS (
          SELECT 1 FROM tarefas x WHERE x.cliente_id=t.cliente_id AND x.nome='IRPJ/CSLL trimestral' AND x.competencia=t.competencia)`);
    if (irDel.rowCount || irRen.rowCount) log.push(`IRPJ/CSLL do Presumido: ${irDel.rowCount} mensal(is) removida(s), ${irRen.rowCount} virou(aram) trimestral`);
    // 4) Recalcula o vencimento das pendentes pelas regras novas (dia útil, feriado, 10º dia útil etc.)
    const pend = await client.query(`SELECT id, nome, competencia, to_char(vencimento,'YYYY-MM-DD') AS venc FROM tarefas
        WHERE status<>'Concluído' AND competencia ~ '^[0-9]{2}/[0-9]{4}$'`);
    let ajustadas = 0;
    for (const t of pend.rows) {
      const novo = vencimentoPorNome(t.nome, t.competencia);
      if (novo && novo !== t.venc) { await client.query('UPDATE tarefas SET vencimento=$1 WHERE id=$2', [novo, t.id]); ajustadas++; }
    }
    if (ajustadas) log.push(`Vencimentos recalculados (dia útil e feriados): ${ajustadas}`);
    await client.query(`INSERT INTO migracoes (nome) VALUES ($1) ON CONFLICT DO NOTHING`, [NOME]);
    if (log.length) await client.query(`INSERT INTO notificacoes (titulo, mensagem, tipo) VALUES ($1,$2,'info')`,
      ['Prazos das obrigações atualizados', log.join(' · ')]);
    await client.query('COMMIT');
    if (log.length) console.log('Correção de prazos:', log.join(' | '));
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally { client.release(); }
}

module.exports = { pool, run, get, all, init, removerDuplicatas, criarIndicesUnicos };
