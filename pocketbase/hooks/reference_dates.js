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
// Segurança: exige sessão válida ($apis.requireAuth). Nenhuma leitura de dados
// por usuário aqui: imported_files não tem campo de dono e suas regras de
// leitura (migração 0089) já liberam list/view para qualquer usuário autenticado
// — o handler segue exatamente o mesmo nível de acesso das regras da coleção.
//
// ⚠ SCOPING DO JSVM: a validação de deploy da PocketBase recusa constantes ou
// funções declaradas no top-level do arquivo e usadas dentro de callbacks — o
// JSVM executa callbacks em um pool separado onde top-level não existe. TODA
// constante/função usada pelo handler vive DENTRO do corpo dele. No top-level
// só fica a chamada routerAdd.
//
// Não usa $app.db(), findAllRecords nem newQuery: apenas findRecordsByFilter
// com filtro e limite, no mesmo padrão dos hooks já implantados. Não altera
// nenhuma regra de coleção.

routerAdd(
  'GET',
  '/backend/v1/custom/reference-dates',
  (e) => {
    // Sem sessão válida, nada é lido (defensivo: requireAuth já cobre).
    if (!e.auth) {
      return e.json(403, { error: 'Forbidden' })
    }

    // ---- Helpers (declarados DENTRO do callback — nunca em top-level) ----

    // Filtro base: apenas registros com data preenchida.
    const BASE_FILTER = 'reference_date != "" && reference_date != null'

    // Limites de segurança: 400 registros de imported_files cobrem anos de
    // importações (1 registro por loja/arquivo/importação). Se estourar, o
    // campo "truncated" avisa o cliente para acionar o reload manual.
    const MAX_SCAN = 400

    // Normaliza DD/MM/AAAA, M/AAAA ou AAAA-MM-DD para MM/AAAA do painel
    // (dia >= 16 vira mês seguinte, regra de conversão do projeto).
    const normalizeToMonthYear = function (raw) {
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
        let mm = parseInt(m[2], 10)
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

    // Ordena desc por MM/AAAA (mais recente primeiro)
    const sortDesc = function (dates) {
      dates.sort(function (a, b) {
        const pa = a.split('/')
        const pb = b.split('/')
        const na = parseInt(pa[1], 10) * 12 + parseInt(pa[0], 10)
        const nb = parseInt(pb[1], 10) * 12 + parseInt(pb[0], 10)
        return nb - na
      })
      return dates
    }

    // Cache de 10s via $app.store() (estado do servidor, sobrevive entre
    // requests): várias páginas abrindo juntas não repetem a varredura, e uma
    // importação recém-concluída aparece em segundos. Se o store não estiver
    // disponível em alguma versão do runtime, segue sem cache (try/catch).
    const readCache = function () {
      try {
        const v = $app.store().get('reference_dates_cache')
        if (v && v.dates && v.at) return v
      } catch (_) {
        // store indisponível: apenas sem cache
      }
      return null
    }
    const writeCache = function (dates, at) {
      try {
        $app.store().set('reference_dates_cache', { dates: dates, at: at })
      } catch (_) {
        // store indisponível: segue sem cache
      }
    }

    const now = new Date().getTime()
    const cached = readCache()
    if (cached && now - cached.at < 10000) {
      return e.json(200, { dates: cached.dates, cached: true, truncated: false })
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

    sortDesc(dates)
    writeCache(dates, now)

    return e.json(200, {
      dates: dates,
      cached: false,
      truncated: rows.length >= MAX_SCAN,
    })
  },
  $apis.requireAuth(),
)
