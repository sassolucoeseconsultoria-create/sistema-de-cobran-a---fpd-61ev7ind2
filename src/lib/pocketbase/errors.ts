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
export function getImportActionErrorMessage(error: unknown): string {
  if (!(error instanceof ClientResponseError)) {
    return error instanceof Error ? error.message : 'Erro inesperado ao gravar a importação.'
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
      return 'O servidor recusou a gravação: a sessão atual não tem permissão para gravar (requer perfil ADM com login recente) ou há dados inválidos na planilha. Faça login novamente com um usuário ADM e tente de novo.'
    }
    return detail
  }

  if (error.status === 404) {
    return 'Registro de destino não encontrado no servidor (pode ter sido removido por outro processo). Tente novamente.'
  }

  return detail || error.message || 'Erro inesperado ao gravar a importação.'
}
