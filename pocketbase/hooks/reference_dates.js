// Rota server-side que devolve as datas de referência distintas do painel,
// consultando UMA coleção leve (imported_files) e normalizando para MM/AAAA.
//
// Por que existe: fetchDistinctReferenceDates (cliente) varria movel/residencial
// com getFullList (páginas de 1000 linhas, 30-96s cada) em CADA página aberta
// do painel. Essas varreduras paralelas saturavam o backend exatamente durante
// a gravação do lote da importação, derrubando a conexão aos 25% ("Failed to
// fetch"). As datas já existem em imported_files (o mês/ano é informado no
// formulário da importação), então NADA aqui toca movel/residencial.
//
// Formato: o painel usa MM/AAAA. Datas gravadas em DD/MM/AAAA são convertidas
// com a regra do projeto: dia <= 15 cai no próprio mês; dia >= 16 cai no mês
// seguinte (08/09/2026 e 14/09/2026 = 09/2026; 30/09/2026 = 10/2026).
//
// Segurança: exige sessão válida ($apis.requireAuth) e papel ADM no handler.
// Não usa $app.db(), findAllRecords nem newQuery: apenas findRecordsByFilter
// com filtro e limite, no mesmo padrão dos hooks já implantados. Não altera
// nenhuma regra de coleção.

// Filtro base: apenas registros com data preenchida. Ordenado por created para
// varrer do mais novo para o mais antigo (as datas novas aparecem primeiro).
const BASE_FILTER = 'reference_date != "" && reference_date != null'

// Limites de segurança: 400 registros de imported_files cobrem anos de
// importações (1 registro por loja/arquivo/importação). Se estourar, o campo
// "truncated" avisa o cliente para acionar o reload manual.
const MAX_SCAN = 400

// Cache de 10s no servidor: várias páginas abrindo juntas não repetem a
// varredura (mesma resposta), e uma importação recém-concluída aparece em
// segundos. Preenchido no primeiro acesso.
let cachedAt = 0
let cachedDates = null

const normalizeToMonthYear = (raw) => {
  const s = String(raw || '').trim()
  if (!s) return ''

  // Já em MM/AAAA (ou M/AAAA)
  let m = s.match(/^(\d{1,2})\/(\d{4})$/)
  if (m) {
    const mm = parseInt(m[1], 10)
    const yyyy = parseInt(m[2], 10)
    if (mm >= 1 && mm <= 12 && yyyy >= 2000 && yyyy <= 2100) {
      return (mm < 10 ? '0' + mm : String(mm)) + '/' + yyyy
    }
    return ''
  }

  // DD/MM/AAAA -> aplica a regra de conversão do painel (dia >= 16 vira mês seguinte)
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/)
  if (m) {
    const dd = parseInt(m[1], 10)
    const mm = parseInt(m[2], 10)
    let yyyy = parseInt(m[3], 10)
    if (dd >= 1 && dd <= 31 && mm >= 1 && mm <= 12 && yyyy >= 2000 && yyyy <= 2100) {
      if (dd >= 16) {
        mm += 1
        if (mm > 12) {
          mm = 1
          yyyy += 1
        }
      }
      return (mm < 10 ? '0' + mm : String(mm)) + '/' + yyyy
    }
    return ''
  }

  // AAAA-MM-DD (ISO curto) -> mesma regra de conversão
  m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/)
  if (m) {
    const yyyy = parseInt(m[1], 10)
    const mm = parseInt(m[2], 10)
    const dd = parseInt(m[3], 10)
    if (dd >= 1 && dd <= 31 && mm >= 1 && mm <= 12 && yyyy >= 2000 && yyyy <= 2100) {
      const effMonth = dd >= 16 ? (mm % 12) + 1 : mm
      const effYear = dd >= 16 && mm === 12 ? yyyy + 1 : yyyy
      return (effMonth < 10 ? '0' + effMonth : String(effMonth)) + '/' + effYear
    }
    return ''
  }

  return ''
}

routerAdd(
  'GET',
  '/backend/v1/custom/reference-dates',
  (e) => {
    if (!e.auth || e.auth.get('role') !== 'ADM') {
      return e.json(403, { error: 'Forbidden' })
    }

    // Cache curto de 10s: protege contra rajadas de páginas abrindo juntas e
    // ainda reflete importações recém-concluídas em segundos.
    const now = new Date().getTime()
    if (cachedDates && now - cachedAt < 10000) {
      return e.json(200, { dates: cachedDates, cached: true, truncated: false })
    }

    let rows = []
    try {
      rows = $app.findRecordsByFilter('imported_files', BASE_FILTER, '-created', MAX_SCAN, 0)
    } catch (err) {
      return e.json(500, {
        error: 'Falha ao ler imported_files: ' + (err && err.message ? err.message : String(err)),
      })
    }

    const dates = []
    const seen = {}
    for (let i = 0; i < rows.length; i++) {
      const raw = rows[i].get('reference_date')
      const normalized = normalizeToMonthYear(raw)
      if (normalized && !seen[normalized]) {
        seen[normalized] = true
        dates.push(normalized)
      }
    }

    // Ordena desc por MM/AAAA (mais recente primeiro)
    dates.sort(function (a, b) {
      const pa = a.split('/')
      const pb = b.split('/')
      const na = parseInt(pb[1], 10) * 12 + parseInt(pb[0], 10)
      const nb = parseInt(pa[1], 10) * 12 + parseInt(pa[0], 10)
      return nb - na
    })

    cachedDates = dates
    cachedAt = now

    return e.json(200, {
      dates: dates,
      cached: false,
      truncated: rows.length >= MAX_SCAN,
    })
  },
  $apis.requireAuth(),
)
