# KANT-AI — karaokê (ex-Karaokê Palco e Sala), versão independente 🎤

Karaokê de festa estilo Guitar Hero de voz, fora do Muse, com link próprio e
microfone liberado pelo navegador.

- **Palco (TV/PC):** o vídeo do YouTube ocupa a tela toda e a interface fica
  **sobreposta** a ele: código da sala e botões em faixa translúcida no topo,
  **osciloscópio e medidor estilo Guitar Hero 3 na parte inferior**: uma
  bússola com agulha que oscila conforme a afinação ao vivo, em três zonas —
  **vermelho** (abaixo de 40), **amarelo** (40–64) e **verde** (65 ou mais).
  A peça inteira só **acende azul ciano depois de 30 segundos contínuos no
  verde**; sair do verde ou calar apaga o ciano e zera a contagem. Ao vivo
  não há número ao lado do osciloscópio — o número aparece na nota final
  de 0 a 100, em quatro cores (vermelho/amarelo/verde/ciano). Quando o **vídeo do YouTube acaba**, o app detecta o fim
  e encerra sozinho exibindo a nota num **círculo grande no centro da tela**,
  na cor do desempenho; se alguém apertar **Encerrar** antes da hora, a nota
  aparece do mesmo jeito, mas com a zoação **"aah, você desistiu"** 😅. O
  círculo some sozinho depois de alguns segundos. Avisos
  de evento (alguém entrou/voltou, pedido enviado) também somem depois de
  5 segundos, deixando a tela limpa; só mensagens que exigem ação ficam.
  Busca, fila, quem está na sala, ranking e últimas notas abrem num
  painel lateral recolhível (botões 🔎 Buscar e 🎵 Fila), sem esconder o vídeo.
- **Pontuação justa (mesma régua pra todos):** nota da música de 0 a 100 =
  **afinação até 70 + presença até 30**, com a decomposição mostrada no
  círculo final. Afinação usa curva calibrada (instante excelente vale quase
  tudo, desafino leve perde pouco, grande perde muito); **presença é por
  janelas + perdão de silêncio**, porque nem toda música tem voz o tempo
  todo: o tempo cantável (depois dos 10s de introdução) é dividido em
  **janelas de 15 segundos** e cantar pelo menos ~2s numa janela faz ela
  valer inteira; **silêncio entre trechos cantados tem os primeiros 20s
  perdoados** (respiro, solo e ponte não punem), só buracão maior que 20s
  seguidos perde. Silêncio no fim não é perdoado: sumir ou desistir no meio
  de um vídeo longo perde presença de verdade. **Combo:** 5 segundos seguidos no verde/ciano sobem
  o multiplicador (x2, x3, x4), visível no palco e no celular; vermelho
  sustentado ou silêncio quebra. O combo vira bônus de até **+7 pontos
  dentro da afinação** (nunca passa de 70). Sem amostras de microfone, sem
  nota.
- **Ranking da noite 🏆:** cada pessoa acumula as notas pela identidade
  persistente; o palco mostra o placar entre as músicas (e no painel), com
  coroa 👑 pro líder, e cada cliente vê sua posição no celular. O líder
  exibe o **multiplicador do campeão: 2X, 4X, 6X…** — cada rodada (música
  pontuada) em que ele segue em primeiro **e canta bem** (nota 65 ou mais)
  sobe +2X; virar líder cantando bem já nasce 2X; cantar mal ou perder a
  liderança reseta o selo. É **prestígio/sequência: não mexe nos pontos**,
  pra não quebrar a justiça da pontuação.
- **Sala com cadastro:** criar o palco gera **código da sala + PIN**. Com
  código + PIN, qualquer aparelho retoma o mesmo palco (mesma fila) — o PIN
  é provado por desafio-resposta e nunca trafega (ver Segurança abaixo).
- **Clientes (até 10):** entram pelo celular lendo o **QR code** ao lado do
  código da sala no palco (cai direto na entrada com a sala preenchida; tocar
  no QR amplia pra TV longe) ou digitando o código, buscam a música
  no YouTube dentro do app (a busca já procura a versão karaokê — ninguém
  precisa caçar link; colar link é só uma alternativa discreta), pedem pra
  fila e veem a vez deles.
- **Identidade e reconexão:** cada navegador guarda uma identidade própria
  (ID + nome no `localStorage`). Se a pessoa fechar a aba, recarregar ou cair
  a conexão, ela volta como **a mesma pessoa** — botão "Voltar pra sala" na
  tela inicial — retomando o lugar e os pedidos, sem criar participante
  duplicado. Quem some fica como "reconectando…" por até 2 minutos antes de
  sair da lista. Vale também pro palco: a sessão (código + PIN) fica lembrada
  neste navegador pra retomar o mesmo palco.
- **Celular como microfone:** quem canta liga o microfone do próprio celular;
  ele mede a afinação ali mesmo e manda só os dados pro palco (a voz não é
  transmitida nem gravada). A TV não precisa de microfone. O microfone local
  do palco também funciona.

## Como funciona por dentro (sem backend)

É um **site estático**: `index.html` + `app.js`. O palco é o host da sala via
WebRTC (PeerJS, usando o servidor público de sinalização do PeerJS só pra
apresentar os aparelhos; depois disso a conversa é direta entre eles).
Clientes conectam no palco pelo código da sala. Não há banco de dados: se o
palco fechar e todo mundo sair, a sala acaba — é festa, não arquivo.

A **busca no YouTube** é o caminho principal dentro do app, sem chave de API
e sem precisar copiar link. Ela corre **em paralelo** por várias rotas, com
timeout curto em cada uma — a primeira que responder vence e fica lembrada
pra próxima busca:

- instâncias públicas do **Piped** (várias, em corrida);
- instâncias do **Invidious** descobertas ao vivo em `api.invidious.io`
  (só as que declaram API + CORS abertos e estão no ar);
- na Vercel, a função serverless `api/search.js` entra na corrida também
  (no GitHub Pages ela não roda e nem é tentada).

Se todas as rotas falharem, o app avisa e oferece abrir a busca no YouTube e
colar o link na opção discreta — que sempre funciona. Honestidade: Piped e
Invidious são serviços públicos de terceiros, sem garantia; instâncias caem,
são limitadas ou bloqueadas pelo YouTube de tempos em tempos. A corrida com
várias rotas + descoberta ao vivo reduz muito a chance de ficar sem busca,
mas não é uma API oficial: se um dia todas caírem juntas, o caminho garantido
continua sendo colar o link (ou hospedar na Vercel, onde a função própria de
busca entra como mais uma rota).

## Segurança (o que foi endurecido)

- **O PIN e o hash dele nunca saem do palco.** Nem no estado enviado aos
  clientes, nem na resposta de takeover. Quem quer assumir o palco recebe um
  **nonce de uso único** (desafio) e devolve uma prova calculada a partir do
  PIN + nonce: a prova capturada não serve pra outro desafio, e adivinhar o
  PIN tem que ser online, com limite de tentativas (falhas demais pausam
  novos desafios por um tempo). PIN de 4 números é cadeado de festa, não de
  banco — mas ninguém mais pega a chave pronta só por estar na sala.
- **Clientes não recebem a identidade de ninguém.** O estado da sala é
  montado por destinatário, sem `clientId`/ID de conexão dos outros — só uma
  marca de "isso é teu" nos próprios pedidos/ranking. Sem isso, um
  participante poderia se passar pelo cantor ou voltar como outra pessoa.
- **O palco valida tudo que recebe:** pedido de música e microfone só são
  aceitos da conexão que entrou na sala (microfone, só da conexão do cantor
  atual — o `byId` declarado na mensagem é ignorado), textos e números têm
  teto/clamp (título, nome, nota 0–100, onda), `videoId` precisa ter formato
  válido, a identidade reservada do palco (`stage:…`) não pode ser
  reivindicada por convidado, e há **limite de taxa por conexão** pra ninguém
  inundar o palco. Mensagem inválida é ignorada sem derrubar a sala. O
  cliente também sanitiza o estado que recebe, então um palco falso não
  injeta HTML nem números malucos na tela de ninguém.

## Hospedar na Vercel (recomendado, grátis)

1. Cria uma conta em [vercel.com](https://vercel.com) (pode entrar com GitHub).
2. No painel, clica em **Add New… → Project**.
3. Sobe esta pasta: ou conecta um repositório do GitHub com estes arquivos,
   ou usa o botão de upload/import de pasta, se aparecer. Também dá pra
   instalar a CLI (`npm i -g vercel`) e rodar `vercel` dentro da pasta.
4. Não precisa configurar nada: framework **Other**, sem build command.
   A Vercel detecta a pasta `api/` e publica a função de busca sozinha.
5. No fim ela te dá o link (algo como `karaoke-palco-sala.vercel.app`).
   Esse é o link da festa: abre na TV Box/PC pra criar o palco e manda pros
   celulares entrarem com o código.

## Alternativa: Netlify ou GitHub Pages (só estático)

- **Netlify:** arrasta a pasta pra [app.netlify.com/drop](https://app.netlify.com/drop).
  O site sobe na hora. (A busca usa a reserva; colar link sempre funciona.
  Pra busca completa no Netlify, a função precisaria ser portada pra
  `netlify/functions/` — a lógica é a mesma do `api/search.js`.)
- **GitHub Pages:** sobe os arquivos num repositório e ativa Pages em
  Settings → Pages. Mesma observação sobre a busca.

> ⚠️ **Microfone exige HTTPS** (ou `localhost`). Vercel/Netlify/GitHub Pages
> já servem em HTTPS, então tá tudo certo. Abrir o arquivo direto do disco
> (`file://`) pode bloquear microfone e conexão entre aparelhos.

## Testar localmente

```bash
cd karaoke-palco-sala-standalone
python3 -m http.server 8000
# abre http://localhost:8000 em duas janelas/abas:
# uma cria o palco, a outra entra na festa com o código
node test.js   # testes da lógica (notas, pontuação, links, código/PIN)
```

Pra testar com o celular na mesma rede, serve na rede local e acessa pelo IP
do PC — mas lembra que fora de `localhost` o navegador pode barrar o
microfone sem HTTPS. O teste completo de microfone é no link hospedado.

## Limitações reais (honestidade)

- **A nota é estimativa de festa, com régua justa.** O navegador não captura
  o áudio do YouTube direto; o microfone ouve voz + acompanhamento do
  ambiente. A afinação instantânea combina clareza harmônica, distância da
  nota, estabilidade e um **encaixe voz × arranjo**: por FFT, o app acha os
  picos do acompanhamento fora dos harmônicos da voz, monta o croma (energia
  por classe de nota) do arranjo e mede quanto a nota cantada pertence a ele
  — voz no acorde encaixa, meio-tom fora não. Esse encaixe tem peso limitado
  (30% do instante) e, se o arranjo não for identificável no espectro, ele
  simplesmente não entra (fallback pra clareza/afinação). É uma estimativa
  honesta a partir do som da sala, não uma leitura da partitura: acompanhamento
  muito alto/baixo, eco ou outra pessoa cantando junto podem enviesar. A
  régua (70/30, combo, cores) é a mesma pra todo mundo, mas não é medida de
  conservatório.
- **Busca sem chave de API** depende de instâncias públicas do Piped/
  Invidious (e, na Vercel, da função serverless que lê a página pública do
  YouTube). São serviços de terceiros sem garantia: podem cair ou ser
  bloqueados. A busca tenta várias rotas em paralelo e lembra a que
  funcionou, mas se todas falharem, resta o botão "abrir no YouTube + colar
  link".
- **Identidade é por navegador.** A pessoa é reconhecida pelo ID guardado no
  `localStorage` daquele navegador: trocar de celular/navegador ou limpar os
  dados do site cria uma identidade nova (a antiga sai da sala depois de
  ~2 minutos desconectada). O PIN do palco lembrado fica guardado neste
  navegador — em aparelho compartilhado, usa "Esquecer esta sala" ao sair.
- **Vídeos com incorporação bloqueada** pelo dono não tocam embutidos; nesse
  caso, escolhe outra versão da música na busca.
- **Palco caído não tem autoridade pra validar ninguém.** Se o aparelho do
  palco fechar de vez, não há servidor pra dizer quem é o palco legítimo:
  quem souber o **código da sala** pode reivindicar o palco primeiro (com
  qualquer PIN novo) e os clientes reconectam nele automaticamente. Ou seja,
  na prática o código é o segredo da festa — trata ele como senha: não posta
  em público, e se suspeitar que vazou, cria uma sala nova com código novo.
  Um palco falso também recebe o nome/identidade de quem reconectar nele
  (a identidade é um ID guardado no navegador, tipo uma chave de retorno:
  quem tiver esse ID volta como aquela pessoa). Pra festa entre conhecidos
  esse risco é aceitável; pra evento público/aberto, não é a ferramenta.
  A sinalização do PeerJS e o WebRTC também expõem metadados de conexão
  (inclusive IP) entre os aparelhos, como em qualquer chamada P2P.
- **Sala vive no palco.** Se o aparelho do palco fechar, os clientes tentam
  reconectar no mesmo código; retomando o palco com código + PIN em outro
  aparelho, a fila volta se ainda houver gente conectada. Se todo mundo sair,
  a sala acaba.
- **Smart TV/Fire TV:** o palco roda no navegador, mas microfone de TV
  costuma ser bloqueado — por isso o celular de quem canta é o microfone.
- A sinalização usa o **servidor público do PeerJS** (grátis). Se ele cair,
  salas novas não abrem até voltar; quem já está conectado continua.

- **Modo leve (TV Box/TV fraca):** liga sozinho quando detecta TV no
  navegador, pouca memória/CPU ou economia de dados — e dá pra forçar
  ligar/desligar no botão 🍃 Modo leve (tela inicial e palco; a escolha fica
  salva). No leve: sem blur/sombras/gradientes sobre o vídeo, sem animações,
  osciloscópio menor a 5 fps (normal: 10), microfone medido a cada 160ms com
  janela menor e FFT do encaixe recalculada a cada 4 quadros (normal: 100ms,
  janela maior, a cada 2), busca com poucas tentativas por rodada, listas do
  painel só montadas com o painel aberto e histórico limitado às últimas 20
  notas. As regras de pontuação são as mesmas; em TV, o ideal continua sendo
  o celular de quem canta como microfone, pra TV só exibir.
