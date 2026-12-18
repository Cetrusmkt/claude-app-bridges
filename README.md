# Claude App Bridges

Pontes locais entre o **Claude Code** e apps de criação: **After Effects** e **Blender** (Cinema 4D planejado).
Substituem plugins de terceiros por servidores MCP próprios: nada sai da máquina, a escrita só
acontece em arquivos liberados pelo usuário e cada edição entra no Desfazer do app como `Claude: …`.

Desenho e decisões: [docs/ARQUITETURA.md](docs/ARQUITETURA.md).

```
After Effects:  Claude Code ──stdio(MCP)──> ae/server.mjs ──osascript DoScriptFile──> AE (ExtendScript: ae/jsx/bridge_lib.jsx)
Blender:        Claude Code ──stdio(MCP)──> blender/server.mjs ──TCP 127.0.0.1:47655──> extensão "Claude Bridge" (blender/handlers.py)
```

## Peças

| Pasta | O que é |
| --- | --- |
| `core/` | Comum às pontes: hub TCP local (dono/relay entre várias sessões do Claude, hot reload), trava entre processos, ajudantes MCP (imagens reduzidas com `sips`), leitor de PNG e kit de teste. |
| `ae/` | `server.mjs` (servidor MCP `ae-bridge`), `transport.mjs` (AppleScript + resultado por arquivo JSON), `jsx/bridge_lib.jsx` (comandos em ExtendScript, relido a cada chamada). |
| `blender/` | `server.mjs` (servidor MCP `blender-bridge`), `handlers.py` (comandos, enviados à extensão a cada conexão), `extension/claude_bridge/` (extensão Blender: conexão, fila na thread principal, diálogo Permitir, painel N > Claude). |
| `test/` | `ae_e2e.mjs`, `blender_e2e.mjs` (Blender sem interface), `blender_gui_check.mjs` (com interface), `fixtures/`. |

## Instalação

Pré-requisitos: macOS, Node 20+, `npm install` na raiz.

### After Effects (testado no 2026 / 26.5.3)

1. No AE: **Settings > Scripting & Expressions > Allow Scripts to Write Files and Access Network** ligado
   (`ae_status` avisa se estiver desligado).
2. Registrar o servidor:
   ```bash
   claude mcp add ae-bridge --scope user -- "$(which node)" /CAMINHO/claude_app_bridges/ae/server.mjs
   ```
3. Nada a instalar dentro do AE. Na primeira vez o macOS pode pedir para o app que roda o Claude controlar o After
   Effects (Ajustes do Sistema > Privacidade e Segurança > Automação).

Outra versão do AE: `AE_BRIDGE_APP="Adobe After Effects 2025"` no ambiente do servidor. `aerender` é achado pelo
Spotlight; `AE_BRIDGE_AERENDER` força o caminho.

### Blender (testado no 5.1.1; extensões exigem 4.2+)

1. Empacotar e instalar a extensão (uma vez; depois os comandos chegam por hot reload):
   ```bash
   /Applications/Blender.app/Contents/MacOS/Blender --factory-startup --command extension build --source-dir blender/extension/claude_bridge --output-dir dist
   ```
   ```bash
   /Applications/Blender.app/Contents/MacOS/Blender --command extension install-file -r user_default -e dist/claude_bridge-0.1.0.zip
   ```
   (ou no Blender: *Edit > Preferences > Get Extensions > ∨ > Install from Disk…*)
2. Registrar o servidor:
   ```bash
   claude mcp add blender-bridge --scope user -- "$(which node)" /CAMINHO/claude_app_bridges/blender/server.mjs
   ```
3. Com o Blender aberto, a barra lateral da 3D View (tecla **N**) ganha a aba **Claude**: conexão, arquivo atual,
   botão *Liberar arquivo atual* e a lista de liberados com *revogar*.

## Segurança

- **Só loopback.** O AE é controlado por AppleScript local; o Blender conecta em `127.0.0.1` (o hub confere o endereço).
- **Trava de escrita por arquivo.** Arquivos criados pela ponte (`ae_new_project`, `bl_new_file`, `save_as`) nascem
  liberados. Em qualquer outro, o primeiro comando de escrita abre **Permitir / Negar** dentro do app (AE: `confirm()`;
  Blender: diálogo modal). A pergunta é um passo separado: se ninguém responder em 90 s, o comando falha e nada roda;
  um *Permitir* tardio só libera o arquivo. A liberação fica guardada no app (AE: `app.settings`; Blender: arquivo
  `claude_bridge_allowed.json` na pasta de configuração) e pode ser revogada (`ae_revoke`, `bl_revoke`, painel N).
- **Código livre conta como escrita.** `ae_run_jsx(_file)` e `bl_run_python` exigem arquivo liberado e o código vai
  para o log da ponte (`logs/`). Atenção: código arbitrário pode fazer qualquer coisa que o app faz; a trava evita
  mexer no arquivo errado, não um uso deliberado para contorná-la.
- **Nunca sobrescreve.** `save_as`, `ae_new_project`, `ae_render` e `bl_render_animation` recusam destino existente
  (no AE, inclusive com outra extensão, porque o output module troca a extensão).
- **Nunca descarta trabalho.** Abrir/criar arquivo é recusado se o aberto tiver alterações não salvas.
- **Fila.** Um comando por vez em cada app (AE: trava entre processos; Blender: fila na thread principal).
- **Renders a partir do arquivo salvo**, em processo separado (`aerender`, `Blender -b`): o app aberto não é alterado.

## Ferramentas

### After Effects (`ae-bridge`)

| Ferramenta | Faz |
| --- | --- |
| `ae_status` | Versão, projeto, alterações pendentes, liberação, preferência de scripts |
| `ae_project_info` | Comps, pastas, footage (e se falta), fila de render |
| `ae_list_layers`, `ae_get_layer` | Camadas; propriedades com valores, keyframes, expressões e erros |
| `ae_check_expressions` | Expressões quebradas/desligadas numa comp |
| `ae_preview_frames` | PNGs de quadros (`saveFrameToPng`) devolvidos ao Claude |
| `ae_run_jsx`, `ae_run_jsx_file` | ExtendScript livre / arquivo `.jsx` (com `#include` relativo), erro com linha |
| `ae_set_property`, `ae_set_keyframes`, `ae_set_expression` | Valor, keyframes (ease com dimensões e tangentes acertadas sozinhas) e expressões |
| `ae_import_files` | Importa para pasta/subpasta do projeto |
| `ae_new_project`, `ae_open_project`, `ae_save_project`, `ae_close_project` | Arquivo do projeto |
| `ae_render` | `aerender` em segundo plano |
| `ae_list_released`, `ae_revoke` | Liberações |

### Blender (`blender-bridge`)

| Ferramenta | Faz |
| --- | --- |
| `bl_status` | Conexão, versão, arquivo, liberação, motor, quadro, resolução, câmera |
| `bl_scene_info`, `bl_get_object` | Cena e detalhes de objeto (bbox em mundo, materiais, F-curves) |
| `bl_look` | Render OpenGL da câmera ou captura da viewport (imagem) |
| `bl_render_preview` | Still com poucas amostras (imagem); restaura as configurações |
| `bl_run_python` | Python com `bpy` (`result` e `print` voltam) |
| `bl_import` | SVG, FBX, OBJ, glTF, USD, STL, PLY, Alembic, BVH, imagem como plano |
| `bl_new_file`, `bl_open_file`, `bl_save_file` | Arquivo |
| `bl_render_animation` | `Blender -b` em segundo plano |
| `bl_list_released`, `bl_revoke`, `bl_reload_handlers` | Liberações e hot reload |

## Testes

```bash
node test/ae_e2e.mjs
```

```bash
node test/blender_e2e.mjs
```

```bash
node test/blender_gui_check.mjs
```

- `ae_e2e.mjs` precisa do AE aberto e sem alterações pendentes. Cria um projeto em `test/out/`, monta comp sintética,
  confere keyframes/expressões/erros com linha/`#include`/cores dos PNGs/`aerender`, e as recusas (projeto não liberado,
  sobrescrita). O diálogo é respondido "Negar" automaticamente (`AE_BRIDGE_AUTODENY=1`).
- `blender_e2e.mjs` roda o Blender **sem interface** numa porta de teste, com a extensão carregada do repositório.
- `blender_gui_check.mjs` usa o Blender aberto (extensão instalada): `bl_look` e o diálogo. `E2E_EXPECT_CLICK=allow`
  ou `deny` para testar o clique; sem isso, confere que o pedido expira sem alterar nada.

Limitações conhecidas: [docs/LIMITACOES.md](docs/LIMITACOES.md).

## Licença

- **MIT** ([LICENSE](LICENSE)) para o repositório em geral: `core/`, `ae/`, `blender/server.mjs`, `test/`, `docs/`.
- **GPL-3.0-or-later** ([LICENSES/GPL-3.0-or-later.txt](LICENSES/GPL-3.0-or-later.txt)) para o código que roda dentro
  do Blender: `blender/extension/claude_bridge/`, `blender/handlers.py` e `test/blender_boot.py`. O Blender exige essa licença de extensões
  que usam a API `bpy`.
