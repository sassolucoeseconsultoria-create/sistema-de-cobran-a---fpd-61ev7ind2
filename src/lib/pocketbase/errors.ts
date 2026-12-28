import { ClientResponseError } from 'pocketbase'

export type FieldErrors = Record<string, string>

export function extractFieldErrors(error: unknown): FieldErrors {
  if (!(error instanceof ClientResponseError)) return {}
  const data = error.response?.data
  if (!data || typeof data !== 'object') return {}
  const errors: FieldErrors = {}
  for (const [field, detail] of Object.entries(data)) {
    if (
      detail &&
      typeof detail === 'object' &&
      'message' in detail &&
      typeof (detail as { message: unknown }).message === 'string'
    ) {
      errors[field] = (detail as { message: string }).message
    }
  }
  return errors
}

export function getErrorMessage(error: unknown): string {
  if (!(error instanceof ClientResponseError)) {
    return error instanceof Error ? error.message : 'An unexpected error occurred.'
  }
  const msgs = Object.values(extractFieldErrors(error))
  return msgs.length > 0 ? msgs.join(' ') : error.message || 'An unexpected error occurred.'
}

/**
 * Mensagem amigável e específica para falhas de gravação na importação.
 * O PocketBase devolve 400 genérico ("Failed to create record.") tanto para
 * validação quanto para regra de acesso falha — aqui traduzimos o motivo real
 * em vez de mostrar o texto cru/genérico do SDK.
 */
/** Texto cru devolvido pelo PocketBase/proxy em falhas 400 genéricas e kills de ~30s. */
const GENERIC_SERVER_ERROR_PATTERN = /something went wrong|while processing your request/i

function translateGenericServerError(status: number): string {
  const codigo = status > 0 ? ` (erro ${status} no processamento)` : ''
  return (
    `O servidor não conseguiu processar a gravação${codigo}. ` +
    `A operação pode ter demorado demais no servidor — aguarde um instante e tente novamente.`
  )
}

export function getImportActionErrorMessage(error: unknown): string {
  if (!(error instanceof ClientResponseError)) {
    const rawMsg = error instanceof Error ? error.message.trim() : ''
    // Erros de rede que chegam como Error puro (fora do SDK), ex.:
    // TypeError: Failed to fetch — traduzir em vez de mostrar o texto cru.
    if (rawMsg) {
      const lower = rawMsg.toLowerCase()
      if (
        lower.includes('failed to fetch') ||
        lower.includes('networkerror') ||
        lower.includes('load failed')
      ) {
        return `Falha de conexão ao gravar os dados. Verifique sua internet e tente novamente. (${rawMsg})`
      }
      if (
        lower.includes('timeout') ||
        lower.includes('timed out') ||
        lower.includes('tempo limite')
      ) {
        return 'O servidor demorou demais para responder (tempo limite). O processo pode continuar pesado no momento — aguarde um instante e tente novamente.'
      }
      if (GENERIC_SERVER_ERROR_PATTERN.test(rawMsg)) {
        return translateGenericServerError(0)
      }
      return rawMsg
    }
    return 'Erro inesperado ao gravar a importação.'
  }

  // status 0: falha de rede / requisição abortada / timeout (sem resposta HTTP
  // do servidor). O SDK devolve ClientResponseError com status 0 e a causa
  // original em originalError. Timeout/abort e queda de rede têm mensagens
  // distintas para que a falha se autodiagnostique.
  if (error.status === 0) {
    const causeMsg =
      error.originalError instanceof Error && error.originalError.message?.trim()
        ? error.originalError.message
        : ''
    const causeName =
      error.originalError instanceof Error && error.originalError.name
        ? error.originalError.name
        : ''
    const cause = `${causeMsg} ${causeName}`.toLowerCase()

    const isTimeout =
      cause.includes('timeout') ||
      cause.includes('timed out') ||
      cause.includes('tempo limite') ||
      causeName === 'timeouterror' ||
      causeName === 'abortexrror'
    const isAbort =
      causeName === 'aborterror' || cause.includes('aborted') || cause.includes('signal is aborted')

    if (isTimeout && !isAbort) {
      return 'O servidor demorou demais para responder (tempo limite). O processo pode continuar pesado no momento — aguarde um instante e tente novamente.'
    }
    if (isAbort) {
      return 'A gravação foi interrompida antes de o servidor responder. Verifique se a importação ainda não está em andamento e tente novamente.'
    }

    return `Falha de conexão ao gravar os dados. Verifique sua internet e tente novamente.${causeMsg ? ` (${causeMsg})` : ''}`
  }

  const detail = getErrorMessage(error)

  if (error.status === 401) {
    return 'Sua sessão expirou ou não é válida. Faça login novamente e tente importar de novo.'
  }

  if (error.status === 403) {
    return `Operação não permitida para o seu perfil: a gravação exige o perfil ADM. (${detail || 'acesso negado'})`
  }

  if (error.status === 400) {
    if (!detail || /^Failed to (create|update) record\.?$/i.test(detail)) {
      const fields = extractFieldErrors(error)
      const fieldMsgs = Object.entries(fields)
        .map(([field, msg]) => `${field}: ${msg}`)
        .join('; ')
      if (fieldMsgs) {
        return `O servidor recusou a gravação por validação de dados — ${fieldMsgs}. Corrija a planilha e tente de novo.`
      }
      return 'O servidor recusou a gravação: a sessão atual não tem permissão para gravar (requer perfil ADM com login recente) ou há dados inválidos na planilha. Faça login novamente com um usuário ADM e tente de novo.'
    }
    if (GENERIC_SERVER_ERROR_PATTERN.test(detail)) {
      return translateGenericServerError(error.status)
    }
    return detail
  }

  if (error.status === 404) {
    return 'Registro de destino não encontrado no servidor (pode ter sido removido por outro processo). Tente novamente.'
  }

  const fallback = detail || error.message || ''
  if (fallback && GENERIC_SERVER_ERROR_PATTERN.test(fallback)) {
    return translateGenericServerError(error.status)
  }
  return fallback || 'Erro inesperado ao gravar a importação.'
}
