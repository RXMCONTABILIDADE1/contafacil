# ContaFácil — Sistema de Obrigações Acessórias
Sistema web completo para gestão de obrigações acessórias de escritórios de contabilidade.
Suporta clientes do **Simples Nacional** e **Lucro Presumido**.

---

## Requisitos

- **Node.js** versão 18 ou superior → https://nodejs.org
- Windows, macOS ou Linux

---

## Instalação passo a passo

### 1. Instale o Node.js
Acesse https://nodejs.org e baixe a versão **LTS**. Instale normalmente.

### 2. Copie a pasta do projeto
Coloque a pasta `contafacil` em qualquer lugar do seu computador, por exemplo:
```
C:\contafacil\        (Windows)
/home/usuario/contafacil/   (Linux/Mac)
```

### 3. Abra o terminal na pasta do projeto
- **Windows**: clique com botão direito dentro da pasta → "Abrir no Terminal"
- **Mac/Linux**: abra o Terminal e use `cd /caminho/para/contafacil`

### 4. Instale as dependências
```bash
npm install
```

### 5. Configure o arquivo .env
Copie o arquivo `.env.example` para `.env`:
```bash
# Windows:
copy .env.example .env

# Mac/Linux:
cp .env.example .env
```
Abra o arquivo `.env` com o Bloco de Notas (ou VS Code) e preencha:
```
SESSION_SECRET=qualquer_texto_longo_e_aleatorio_aqui
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_USER=seu_email@gmail.com
SMTP_PASS=sua_senha_de_app_do_gmail
EMAIL_FROM=ContaFácil <seu_email@gmail.com>
EMAIL_ESCRITORIO=contabilidade@seuescritorio.com.br
```

> **Como gerar senha de app no Gmail:**
> 1. Acesse myaccount.google.com
> 2. Segurança → Verificação em duas etapas (ative se necessário)
> 3. Senhas de app → selecione "Outro" → gere a senha
> 4. Cole essa senha de 16 caracteres no campo `SMTP_PASS`

### 6. Inicie o sistema
```bash
npm start
```

### 7. Acesse no navegador
Abra: **http://localhost:3000**

No primeiro acesso de um banco novo é criado um usuário inicial (veja `ADMIN_EMAIL` e `ADMIN_PASSWORD` no `.env.example`). Troque a senha em **Configurações > Senha de login**.

---

## Funcionalidades

- Dashboard da competência, clientes em atraso, agenda, retificações e avisos de segurança
- **Competência**: grade clientes × obrigações com baixa em lote (data e recibo)
- Obrigações geradas por regime e folha, com prazos de 2026/2027, dia útil e feriados (`services/prazos.js`)
- "Em atraso" calculado sempre que o sistema é aberto (o servidor gratuito dorme)
- Clientes: cadastro, importação CSV, inativar/reativar sem perder histórico
- Financeiro com senha, Opções 2027, CCT, Monitor Fiscal, portal do cliente e documentos
- Resumo diário por e-mail (Resend, Brevo ou SMTP)
- **Backup** completo em JSON em Configurações > Segurança e backup
- Banco PostgreSQL (Neon) · hospedagem Render

---

## Backup dos dados

Em **Configurações > Segurança e backup**, baixe o backup toda semana e guarde em local seguro.
