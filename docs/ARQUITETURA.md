# Arquitetura

Pontes locais entre o Claude Code e apps de criação (After Effects, Blender; Cinema 4D planejado). Princípios:
nada sai da máquina, a escrita só acontece em documentos liberados pelo usuário, e cada edição entra no Desfazer do
app como `Claude: …`.

## Desenho geral

- **Um repositório, um servidor MCP por app** (`ae-bridge`, `blender-bridge`, futuro `c4d-bridge`). As pontes
  compartilham o `core/` (hub, trava, ajudantes MCP, kit de teste), mas cada app é um processo separado: um app
  fechado ou com erro não derruba os outros.
- **Transporte**: Claude Code ⇄ stdio (MCP, `@modelcontextprotocol/sdk`) ⇄ servidor da ponte ⇄ app.
  Só loopback (`127.0.0.1`).
- **Hub dono/relay** (`core/hub.mjs`): a 1ª sessão do Claude vira dona da porta; as outras viram *relay* e usam a
  mesma conexão com o app. Se a dona sai, a próxima assume e o app reconecta sozinho.
- **Hot reload**: o servidor envia os comandos (`blender/handlers.py`) ao app a cada conexão; no AE a biblioteca
  `ae/jsx/bridge_lib.jsx` é relida a cada chamada. Mudar um comando não exige reinstalar nada.
- **Fila**: um comando por vez em cada app.
- **Portas** (127.0.0.1): Blender 47655, C4D 47656 (reservada); 47654 reservada para um futuro painel do AE.
- **Protocolo** (TCP, uma linha JSON por mensagem): `hello {role, app, version}` → `call {id, cmd, args}` →
  `result {id, ok, result|error}`; `load_handlers {source}` para hot reload. TCP simples evita instalar pacotes
  dentro do Python do app.

## After Effects

- **`osascript` + ExtendScript, sem painel.** Plugins UXP de terceiros no AE exigem 27.1+ (beta); CEP novo está em
  fim de vida. Cada chamada gera um `.jsx` temporário que carrega `bridge_lib.jsx` com `$.evalFile`, roda o comando
  dentro de `app.beginUndoGroup("Claude: …")` e `try/catch`, e grava o resultado num arquivo JSON (o
  `DoScriptFile` só devolve 0/1). O Claude recebe o erro com arquivo, linha e mensagem.
- Exige a preferência *Allow Scripts to Write Files and Access Network*.
- Render pelo `aerender` em segundo plano, a partir do `.aep` salvo.
- Evolução possível: painel UXP quando o AE 27.1+ for a versão de produção (status visível, botões de liberação).

## Blender

- **Extensão própria "Claude Bridge"** (`blender_manifest.toml`, Blender 4.2+), sem dependências externas e sem
  telemetria. É cliente TCP do hub, com reconexão automática; o socket fica numa *thread* e os comandos rodam na
  *thread* principal por `bpy.app.timers` (o `bpy` não é seguro fora dela). Sem interface (`Blender -b`), um laço
  próprio processa a fila.
- Painel na barra lateral (N > Claude): conexão, arquivo atual, *Liberar arquivo atual*, lista com *revogar*.
- Render final por `Blender -b arquivo.blend` em segundo plano, a partir do arquivo salvo.

## Cinema 4D (planejado)

- Plugin Python `.pyp` na pasta `plugins` das preferências do C4D, cliente TCP do hub (47656) numa *thread*;
  comandos na *thread* principal por um `MessageData` acordado com `c4d.SpecialEventAdd`.
- Diálogo `c4d.gui.QuestionDialog` Permitir/Negar, `StartUndo/AddUndo/EndUndo`, render pelo `Commandline.app`.
- Ferramentas mínimas: status, lista de objetos, parâmetros, prévia, run_python, novo/abrir/salvar, render.

## Segurança

- Liberação por caminho de arquivo. Documentos criados pela ponte nascem liberados; os outros pedem **Permitir /
  Negar** dentro do app, num passo separado do comando (90 s sem resposta = negado; um *Permitir* tardio só libera).
- Cada comando de escrita leva o caminho esperado (`__expect`): se o usuário trocou de documento no meio, a ponte
  recusa.
- `ae_run_jsx(_file)` e `bl_run_python` contam como escrita e vão para o log. Código arbitrário pode fazer qualquer
  coisa que o app faz: a trava evita mexer no arquivo errado, não um uso deliberado para contorná-la.
- Nunca sobrescreve arquivo existente; nunca descarta alterações não salvas.

## O que fica de fora

| Recurso | Por quê | Alternativa |
| --- | --- | --- |
| Geração de imagem/vídeo/3D por IA, render na nuvem | Serviços pagos fora da máquina | Gerar em outra ferramenta e importar (`bl_import`, `ae_import_files`) |
| Receitas prontas de AE (logo reveal, lower third etc.) | Muito específicas | Bibliotecas JSX do próprio projeto via `ae_run_jsx_file` |
| Instalar add-ons pelo Claude | Código entrando no app sem a pessoa ver | Instalação manual documentada |
| Telemetria | Nenhum dado sai da máquina | — |

## Testes

Os testes falam com o servidor pelo MCP (o mesmo caminho do Claude), usam documentos e mídia sintéticos em
`test/out/`, conferem quadros exportados pela cor (`core/png.mjs`) e testam as recusas. Ver o README.
