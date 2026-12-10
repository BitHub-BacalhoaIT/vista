# VISTA – site público

Site do VISTA (Bacalhôa), aberto a qualquer pessoa, sem conta Claude.

- **Site:** GitHub Pages → `https://bithub-bacalhoait.github.io/vista/`
- **Dados** (propostas, fotografias, gostos, comentários, denúncias, moderação, edições, capa): Cloudflare, plano gratuito
  - Worker `vista-api` – a API
  - D1 `vista-db` – a base de dados
  - KV `vista-imagens` – as imagens

O site é o mesmo do artefacto "VISTA Editions". As únicas alterações ao código original são:
1. carregar `config.js` e `vista-backend.js`, que fazem a ligação aos dados no Cloudflare;
2. os endereços das imagens apontam para a API (`api.img` usa `window.VISTA_BLOB`, e a cópia pública das imagens vai buscá-las com `api.img`);
3. o link de partilha usa o endereço do próprio site (`SHARE_BASE = ""`);
4. a imagem usada para desenhar o rótulo na página de uma fotografia é carregada com `img.crossOrigin = "anonymous"`. As imagens vêm da API, que está noutro endereço; sem isto, o browser bloqueia os downloads do rótulo (PNG, PDF e Stories).

Ficheiros publicados no site: `index.html`, `vista-backend.js`, a pasta `img/` (imagens fixas da página) e o `config.js`, gerado em cada publicação. Um ficheiro novo só chega ao site se for acrescentado ao passo "Preparar o site" do workflow.

**Para publicar uma nova versão exportada do artefacto:** substituir o `index.html` e a pasta `img/` pelos do zip e voltar a aplicar as 4 alterações acima. Testar localmente antes de enviar para `main`.

A tradução automática das edições (que usava o Claude) não está disponível; as traduções escrevem-se à mão no formulário.

## Como publicar

Tudo é publicado automaticamente pelo GitHub Actions (`.github/workflows/publicar.yml`) quando há alterações no ramo `main`.

Segredos necessários em **Settings → Secrets and variables → Actions**:

| Segredo | O que é |
|---|---|
| `CLOUDFLARE_API_TOKEN` | Token da conta Cloudflare (permissões: Workers Scripts, Workers KV Storage, D1 – Edit; Account Settings – Read; Workers subdomain – Read) |
| `CLOUDFLARE_ACCOUNT_ID` | ID da conta Cloudflare |
| `VISTA_MOD_CODES` | Moderadores e códigos de acesso, no formato `nome:codigo,nome2:codigo2` |

Em **Settings → Pages**, a origem tem de ser **GitHub Actions**.

## Moderação

1. Abrir `https://bithub-bacalhoait.github.io/vista/?moderador`
2. Introduzir o código de moderador.
3. No menu aparece **Moderar**. Aí aprovam-se/rejeitam-se propostas, fotografias e comentários, fecham-se denúncias, gerem-se as edições e muda-se a foto de capa.

Para sair do modo de moderador: abrir o site com `?sair`.
Para retirar o acesso a alguém: tirar o nome dessa pessoa de `VISTA_MOD_CODES` e voltar a correr o workflow. Os códigos devem ser longos e difíceis de adivinhar.

## Visitantes

Cada visitante recebe automaticamente uma identificação anónima guardada no browser (sem email nem palavra-passe). É com ela que vê "As minhas propostas" e dá gostos. Se limpar os dados do browser ou mudar de dispositivo, deixa de ver as suas propostas antigas (que continuam no site, se aprovadas).

## Limites do plano gratuito do Cloudflare

- 100 000 pedidos à API por dia
- Base de dados: 5 GB
- Imagens (KV): 1 GB, 1 000 imagens novas por dia, 100 000 leituras por dia (as imagens ficam em cache no browser)

Se um dia não chegar, o plano Workers Paid (cerca de 5 USD/mês) levanta estes limites sem alterar nada no site.

## Testar localmente

```bash
cd worker
npm install
npx wrangler d1 migrations apply vista-db --local
npx wrangler d1 execute vista-db --local --file seed/0001_content.sql
# criar worker/.dev.vars com TOKEN_SECRET, MOD_CODES e ALLOWED_ORIGINS=http://localhost:8080
npx wrangler dev --port 8787
# noutro terminal, na raiz:
echo 'window.VISTA_API = "http://127.0.0.1:8787";' > config.js
python3 -m http.server 8080
```
