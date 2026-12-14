// Reexporta a instância ÚNICA de PocketBase (definida em './instance').
// NÃO criar outra instância aqui: isso divide o authStore e desautentica
// requests silenciosamente (sintoma "200 mas tela vazia").
// Reexport obrigatório dos utilitários de sessão — ver clientSurface.test.ts.
import pb from './instance'

export { pb }
export default pb

export {
  AUTH_REDIRECT_KEY,
  SESSION_EXPIRED_BANNER_KEY,
  handleSessionExpired,
  isSessionExpiredError,
} from './session'
