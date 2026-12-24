// Função serverless (Vercel) de busca no YouTube sem chave de API.
// Lê a página pública de resultados e extrai os vídeos do ytInitialData.
// Se o YouTube mudar o formato ou bloquear, o app cai pra reserva
// client-side e pro pedido por link — nada quebra.
export default async function handler(req, res) {
  const q = (req.query && req.query.q) || '';
  if (!q) return res.status(400).json({ error: 'missing q' });
  try {
    const url = 'https://www.youtube.com/results?search_query=' + encodeURIComponent(q) + '&hl=pt-BR';
    const r = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
        'Accept-Language': 'pt-BR,pt;q=0.9'
      }
    });
    if (!r.ok) return res.status(502).json({ error: 'youtube ' + r.status });
    const html = await r.text();
    const m = html.match(/var ytInitialData = (\{.+?\});<\/script>/s);
    if (!m) return res.status(502).json({ error: 'formato inesperado' });
    const data = JSON.parse(m[1]);
    const results = [];
    const seen = new Set();
    (function walk(node) {
      if (!node || typeof node !== 'object' || results.length >= 12) return;
      const v = node.videoRenderer;
      if (v && v.videoId && !seen.has(v.videoId)) {
        seen.add(v.videoId);
        const title = (v.title && v.title.runs && v.title.runs.map(x => x.text).join('')) || 'Vídeo';
        const channel = (v.ownerText && v.ownerText.runs && v.ownerText.runs[0] && v.ownerText.runs[0].text) || '';
        results.push({
          videoId: v.videoId, title, channel,
          thumb: 'https://i.ytimg.com/vi/' + v.videoId + '/mqdefault.jpg'
        });
      }
      for (const k in node) walk(node[k]);
    })(data);
    res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate=600');
    return res.status(200).json({ results });
  } catch (e) {
    return res.status(502).json({ error: String(e && e.message || e) });
  }
}
