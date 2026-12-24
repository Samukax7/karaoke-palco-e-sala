# Karaokê Palco e Sala — versão independente 🎤

Karaokê de festa estilo Guitar Hero de voz, fora do Muse, com link próprio e
microfone liberado pelo navegador.

- **Palco (TV/PC):** vídeo do YouTube grande, fila de pedidos, quem canta,
  próximo, quantas pessoas na sala, osciloscópio e contador de afinação que
  muda de cor — **vermelho** desafinou, **verde** mandando bem, **azul ciano**
  excepcional — com nota final de 0 a 100.
- **Sala com cadastro:** criar o palco gera **código da sala + PIN**. Com
  código + PIN, qualquer aparelho retoma o mesmo palco (mesma fila).
- **Clientes (até 10):** entram pelo celular só com o código, buscam a música
  no YouTube dentro do app (a busca já procura a versão karaokê), pedem pra
  fila e veem a vez deles. Colar o link do vídeo também funciona.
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

A **busca no YouTube** usa a função serverless `api/search.js` (na Vercel ela
roda sozinha, sem chave de API). Em hospedagem 100% estática (GitHub Pages,
Netlify sem função), o app tenta instâncias públicas do Invidious como
reserva e, se falhar, mostra o botão pra buscar no YouTube e colar o link —
que sempre funciona.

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

- **A nota é estimativa de festa.** O navegador não captura o áudio do
  YouTube direto; o microfone ouve voz + acompanhamento do ambiente, e a
  pontuação vem da clareza harmônica e da estabilidade da nota detectada.
  Funciona pra brincadeira do contador de cores, não é medida de conservatório.
- **Busca sem chave de API** depende da página pública do YouTube (função
  serverless) ou de instâncias do Invidious (reserva). Se o YouTube mudar o
  formato ou bloquear, a busca cai pro botão "abrir no YouTube + colar link".
- **Vídeos com incorporação bloqueada** pelo dono não tocam embutidos; nesse
  caso, escolhe outra versão da música na busca.
- **Sala vive no palco.** Se o aparelho do palco fechar, os clientes tentam
  reconectar no mesmo código; retomando o palco com código + PIN em outro
  aparelho, a fila volta se ainda houver gente conectada. Se todo mundo sair,
  a sala acaba.
- **Smart TV/Fire TV:** o palco roda no navegador, mas microfone de TV
  costuma ser bloqueado — por isso o celular de quem canta é o microfone.
- A sinalização usa o **servidor público do PeerJS** (grátis). Se ele cair,
  salas novas não abrem até voltar; quem já está conectado continua.
