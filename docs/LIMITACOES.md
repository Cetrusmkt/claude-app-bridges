# Limitações e cuidados encontrados

Testado em 17/12/2026: After Effects 2026 (26.5.3), Blender 5.1.1, macOS, Mac mini M4 Pro.

## After Effects

- **Sem UXP de terceiros no 26.x.** Plugins UXP no AE estão em beta pública e exigem AE 27.1+. Por isso a ponte usa
  ExtendScript por AppleScript, que não precisa instalar nada no AE. Reavaliar quando o 27.1+ for a versão de produção.
- **`DoScript`/`DoScriptFile` devolvem só 0/1**, nunca o valor do script. A ponte grava o resultado num JSON temporário
  (`$TMPDIR/claude_app_bridges/ae`), o que exige *Allow Scripts to Write Files and Access Network* ligado. Sem a
  preferência, o AppleScript devolve 0 e nada aparece: `ae_status` e a mensagem de erro avisam.
- **AE ocupado** (diálogo aberto, texto ou expressão em edição, render na fila do próprio AE): o AppleScript espera até o
  tempo limite e a ponte devolve "não respondeu".
- **`confirm()` não tem tempo limite.** O diálogo Permitir fica aberto até alguém responder, e o AE fica travado
  enquanto isso. A ponte desiste em 90 s (configurável com `AE_BRIDGE_ASK_TIMEOUT`); como a pergunta é uma chamada
  separada do comando, um *Permitir* tardio só libera o projeto, sem executar nada.
- **`saveFrameToPng` é assíncrono**: a ponte espera o arquivo parar de crescer antes de devolver a imagem.
- **`aerender` troca a extensão** conforme o output module (o padrão é H.264: `.mov` vira `.mp4`). A ponte lê o
  caminho real no log e recusa render se já houver arquivo com o mesmo nome base. O `aerender` também cria uma pasta
  `<projeto>.aep Logs` ao lado do projeto. Ele roda em paralelo com o AE aberto (testado).
- **Keyframes**: `setTemporalEaseAtKey` precisa de um `KeyframeEase` por dimensão em propriedades não espaciais
  (Scale = 2 ou 3) e de um só em espaciais (Position); `setSpatialTangentsAtKey` exige arrays com o número de dimensões
  do valor (3 em Position, mesmo em camada 2D). `ae_set_keyframes` acerta os dois sozinho (eram erros reais em
  projetos de animação com rig).
- **Erro de expressão**: o AE desliga a expressão e preenche `expressionError` só depois de avaliá-la;
  `ae_set_expression` e `ae_check_expressions` forçam a avaliação.
- **`#include` relativo** funciona em `ae_run_jsx_file` (o `$.evalFile` resolve a partir da pasta do arquivo).
- **Erros de `ae_run_jsx`** trazem a linha relativa ao código enviado; erros de arquivo `.jsx` trazem arquivo e linha.
- **`app.project.dirty`** existe no 26.x e é usado para nunca descartar trabalho não salvo.

## Blender

- **`bpy` só na thread principal.** A extensão recebe pela rede numa thread e executa por `bpy.app.timers`
  (com interface) ou num laço próprio (sem interface, `run_background`).
- **Diálogo Permitir** (`invoke_props_dialog`): tirar o mouse de cima fecha o diálogo como *Cancelar* (= negado, o lado
  seguro). Sem interface (`blender -b`) não há como perguntar: a escrita em arquivo não liberado é recusada.
- **`bl_look` precisa de interface** (render OpenGL e captura de área usam a janela). Sem interface, use
  `bl_render_preview`.
- **Arquivo sem título**: só é liberado se foi criado pela ponte (`bl_new_file`); qualquer outro arquivo carregado
  zera essa marca (`load_post`).
- **Licença**: a extensão importa `bpy`, então é GPL-3.0-or-later (exigência do Blender). O resto do repositório pode
  ter outra licença.
- O add-on comunitário **mcp-for-blender** (porta 9876) convive com esta extensão (porta 47655).

## Ainda não verificado

- Clique humano em **Permitir/Negar** nos dois apps (os testes automáticos cobrem a recusa automática e a expiração).

## Verificado à parte

- Duas sessões do Claude na mesma ponte do Blender: a 2ª vira *relay*, chamadas em paralelo funcionam, e quando a
  dona sai a 2ª assume a porta e a extensão reconecta sozinha (17/12/2026).
