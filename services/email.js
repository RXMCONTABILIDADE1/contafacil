// services/email.js — Envio de e-mails (alerta diário e teste)
// Três formas de envio, na ordem: Resend (RESEND_API_KEY), Brevo (BREVO_API_KEY) ou SMTP (SMTP_USER/SMTP_PASS).
// O plano gratuito do Render bloqueia as portas de SMTP; nesse caso use Resend ou Brevo (envio por HTTPS).
const nodemailer = require('nodemailer');
const { all, get, run } = require('../db/database');
const { hojeBR, somaDias } = require('./prazos');

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const dataBR = s => { const v = String(s || '').slice(0, 10).split('-'); return v.length === 3 ? `${v[2]}/${v[1]}/${v[0]}` : '—'; };

function meioDeEnvio() {
  if (process.env.RESEND_API_KEY) return 'Resend';
  if (process.env.BREVO_API_KEY) return 'Brevo';
  if (process.env.SMTP_USER && process.env.SMTP_PASS) return 'SMTP';
  return null;
}
function remetente() {
  return process.env.EMAIL_FROM || process.env.SMTP_USER || 'ContaFácil <onboarding@resend.dev>';
}

async function enviarEmail({ to, subject, html }) {
  const meio = meioDeEnvio();
  if (!meio) throw new Error('Envio de e-mail não configurado: defina RESEND_API_KEY, BREVO_API_KEY ou SMTP_USER/SMTP_PASS no Render.');
  const destinos = String(to).split(/[,;]/).map(s => s.trim()).filter(Boolean);
  if (!destinos.length) throw new Error('Nenhum destinatário informado.');
  if (meio === 'Resend') {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST', headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: remetente(), to: destinos, subject, html })
    });
    if (!r.ok) throw new Error(`Resend recusou o envio (HTTP ${r.status}): ${(await r.text()).slice(0, 200)}`);
    return meio;
  }
  if (meio === 'Brevo') {
    const m = /^(.*)<(.+)>$/.exec(remetente());
    const sender = m ? { name: m[1].trim() || 'ContaFácil', email: m[2].trim() } : { name: 'ContaFácil', email: remetente() };
    const r = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST', headers: { 'api-key': process.env.BREVO_API_KEY, 'Content-Type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ sender, to: destinos.map(email => ({ email })), subject, htmlContent: html })
    });
    if (!r.ok) throw new Error(`Brevo recusou o envio (HTTP ${r.status}): ${(await r.text()).slice(0, 200)}`);
    return meio;
  }
  const porta = parseInt(process.env.SMTP_PORT || '587');
  const transporte = nodemailer.createTransport({
    host: process.env.SMTP_HOST || 'smtp.gmail.com', port: porta, secure: porta === 465,
    connectionTimeout: 15000, greetingTimeout: 15000,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
  });
  await transporte.sendMail({ from: remetente(), to: destinos.join(', '), subject, html });
  return meio;
}

function templateAlerta(tarefas, titulo) {
  const cor = t => t.status === 'Em atraso' ? '#A32D2D' : '#854F0B';
  const fundo = t => t.status === 'Em atraso' ? '#FCEBEB' : '#FAEEDA';
  const linhas = tarefas.map(t => `
    <tr>
      <td style="padding:8px 12px;border-bottom:1px solid #eee">${esc(t.nome)}${t.competencia ? `<br><span style="color:#888;font-size:11px">comp. ${esc(t.competencia)}</span>` : ''}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #eee">${t.cliente_codigo ? 'Nº ' + String(t.cliente_codigo).padStart(3, '0') + ' · ' : ''}${esc(t.cliente_nome)}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #eee;color:${cor(t)};font-weight:bold">${dataBR(t.vencimento)}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #eee"><span style="background:${fundo(t)};color:${cor(t)};padding:2px 8px;border-radius:20px;font-size:12px">${esc(t.status)}</span></td>
    </tr>`).join('');
  return `<!DOCTYPE html>
<html lang="pt-BR"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="font-family:Arial,sans-serif;background:#f5f5f5;margin:0;padding:20px">
  <div style="max-width:680px;margin:0 auto;background:#fff;border-radius:8px;overflow:hidden;border:1px solid #e0e0e0">
    <div style="background:#001483;padding:20px 24px">
      <h1 style="color:#fff;margin:0;font-size:20px">ContaFácil — Alerta de obrigações</h1>
      <p style="color:#c9d1ff;margin:4px 0 0;font-size:13px">${esc(titulo)}</p>
    </div>
    <div style="padding:24px">
      <table style="width:100%;border-collapse:collapse;font-size:13px">
        <thead><tr style="background:#eef1ff">
          <th style="padding:8px 12px;text-align:left;color:#001483">Obrigação</th>
          <th style="padding:8px 12px;text-align:left;color:#001483">Cliente</th>
          <th style="padding:8px 12px;text-align:left;color:#001483">Vencimento</th>
          <th style="padding:8px 12px;text-align:left;color:#001483">Status</th>
        </tr></thead>
        <tbody>${linhas}</tbody>
      </table>
      <p style="color:#666;font-size:12px;margin-top:24px;padding-top:16px;border-top:1px solid #eee">
        Enviado automaticamente pelo ContaFácil. Dê baixa nas obrigações no sistema para que saiam deste aviso.
      </p>
    </div>
  </div>
</body></html>`;
}

async function registrarEnvio(ok, mensagem) {
  try {
    await run(`UPDATE config_email SET ultimo_envio_em=CURRENT_TIMESTAMP, ultimo_envio_ok=?, ultimo_envio_msg=? WHERE id=1`, [ok ? 1 : 0, String(mensagem || '').slice(0, 500)]);
  } catch (e) { /* coluna ainda não criada */ }
}

// Resumo do dia: obrigações em atraso + as que vencem nos próximos N dias (só clientes ativos)
async function enviarAlertaDiario({ forcar = false } = {}) {
  const cfg = await get('SELECT * FROM config_email WHERE id = 1');
  if (!cfg) return { enviado: false, motivo: 'Configuração de e-mail não encontrada.' };
  if (!forcar && !Number(cfg.ativo)) return { enviado: false, motivo: 'Alerta diário desligado.' };
  const destino = cfg.email_escritorio || process.env.EMAIL_ESCRITORIO;
  if (!destino) return { enviado: false, motivo: 'Informe o e-mail do escritório em Configurações.' };

  const hoje = hojeBR();
  const limite = somaDias(hoje, Number(cfg.dias_antecedencia) || 5);
  const tarefas = await all(`
    SELECT t.nome, t.competencia, t.status, to_char(t.vencimento,'YYYY-MM-DD') AS vencimento,
           c.nome AS cliente_nome, c.codigo AS cliente_codigo
    FROM tarefas t JOIN clientes c ON c.id = t.cliente_id AND c.ativo = 1
    WHERE t.status <> 'Concluído' AND t.vencimento <= ?
    ORDER BY t.vencimento ASC, c.nome ASC`, [limite]);
  if (!tarefas.length) {
    await registrarEnvio(true, 'Nada vencendo: e-mail não precisou ser enviado.');
    return { enviado: false, motivo: 'Nenhuma obrigação vencendo ou em atraso.' };
  }
  const atrasadas = tarefas.filter(t => t.vencimento < hoje).length;
  try {
    const meio = await enviarEmail({
      to: destino,
      subject: `[ContaFácil] ${atrasadas} em atraso · ${tarefas.length - atrasadas} vencendo até ${dataBR(limite)}`,
      html: templateAlerta(tarefas, `Resumo de ${dataBR(hoje)} · obrigações em atraso e que vencem nos próximos ${Number(cfg.dias_antecedencia) || 5} dias`),
    });
    await registrarEnvio(true, `Enviado para ${destino} via ${meio} (${tarefas.length} obrigações).`);
    return { enviado: true, destino, quantidade: tarefas.length };
  } catch (err) {
    console.error('Erro ao enviar e-mail:', err.message);
    await registrarEnvio(false, err.message);
    try {
      await run('INSERT INTO notificacoes (titulo, mensagem, tipo) VALUES (?, ?, ?) RETURNING id',
        ['E-mail de alerta não enviado', err.message.slice(0, 300), 'alerta']);
    } catch (e) { /* ignora */ }
    throw err;
  }
}

async function enviarTesteEmail(destino) {
  const meio = await enviarEmail({
    to: destino,
    subject: '[ContaFácil] Teste de configuração de e-mail',
    html: `<div style="font-family:Arial,sans-serif;padding:24px;max-width:500px">
      <h2 style="color:#001483">ContaFácil — Teste de e-mail</h2>
      <p>Se você recebeu este e-mail, o envio está funcionando.</p>
      <p style="color:#666;font-size:12px">Enviado em ${new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}</p>
    </div>`,
  });
  await registrarEnvio(true, `Teste enviado para ${destino} via ${meio}.`);
  return meio;
}

module.exports = { enviarAlertaDiario, enviarTesteEmail, enviarEmail, templateAlerta, meioDeEnvio };
