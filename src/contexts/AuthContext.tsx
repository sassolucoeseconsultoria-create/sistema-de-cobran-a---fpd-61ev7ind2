import React, { createContext, useContext, useEffect, useState, useMemo } from 'react'
import type { RecordModel } from 'pocketbase'
import pb, { handleSessionExpired, isSessionExpiredError } from '@/lib/pocketbase/client'
import {
  storeSessionPassword,
  clearSessionPassword,
  getSessionPassword,
} from '@/services/tarefasIntegration'

export type UserRole = 'ADM' | 'Coordenador' | 'Supervisor' | 'Gerente'

export interface User extends RecordModel {
  email: string
  name?: string
  avatar?: string
  role?: UserRole
  fone?: string
  lojas?: string[]
  ativo?: boolean
}

interface AuthContextType {
  user: User | null
  token: string | null
  loading: boolean
  login: (email: string, pass: string) => Promise<void>
  logout: () => void
  refreshAuth: () => Promise<void>
}

const AuthContext = createContext<AuthContextType | undefined>(undefined)

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(pb.authStore.record as User | null)
  const [token, setToken] = useState<string | null>(pb.authStore.token)
  const [loading, setLoading] = useState(true)

  const refreshAuth = async () => {
    if (pb.authStore.isValid) {
      try {
        const refreshed = await pb.collection('users').authRefresh()
        setUser(refreshed.record as User | null)
      } catch (err: unknown) {
        if (isSessionExpiredError(err)) {
          handleSessionExpired('Sua sessão foi encerrada. Faça login novamente.')
          setUser(null)
          setToken(null)
        }
      }
    }
  }

  useEffect(() => {
    // Token salvo porém expirado: o authStore ainda tem o registro, mas as listagens
    // com regra `@request.auth.id != ''` voltam 200 vazio. Encerra a sessão aqui
    // para a rota protegida mandar ao login com aviso, em vez de carregar telas vazias.
    if (pb.authStore.token && !pb.authStore.isValid) {
      handleSessionExpired('Sua sessão foi encerrada. Faça login novamente.')
      setUser(null)
      setToken(null)
      setLoading(false)
      return
    }

    // Sync initial state and attempt refresh if valid to get up-to-date custom fields
    setUser(pb.authStore.record as User | null)
    setToken(pb.authStore.token)

    if (pb.authStore.isValid) {
      pb.collection('users')
        .authRefresh()
        .then((res) => {
          setUser(res.record as User | null)
        })
        .catch((err: unknown) => {
          if (isSessionExpiredError(err)) {
            handleSessionExpired('Sua sessão foi encerrada. Faça login novamente.')
            setUser(null)
            setToken(null)
          }
        })
        .finally(() => {
          setLoading(false)
        })
    } else {
      setLoading(false)
    }

    // Listen for auth state changes
    const unsub = pb.authStore.onChange((newToken, newModel) => {
      setToken(newToken)
      setUser(newModel as User | null)
    })

    return () => {
      unsub()
    }
  }, [])

  const login = async (email: string, pass: string) => {
    const res = await pb.collection('users').authWithPassword(email.trim(), pass)
    // Sessão gravada no authStore: se não estiver válida, o login não pode ser
    // considerado concluído (senão a rota protegida devolve silenciosamente ao /login).
    if (!pb.authStore.isValid) {
      throw new Error('AUTH_SESSION_NOT_STORED: a sessão não foi gravada após o login.')
    }
    // Atualiza o estado diretamente com a resposta do login, sem depender só do
    // listener onChange: o ProtectedRoute decide pelo `user` do contexto.
    setToken(pb.authStore.token)
    setUser((res.record ?? pb.authStore.record) as User | null)
    storeSessionPassword(pass)
  }

  const logout = () => {
    pb.authStore.clear()
    clearSessionPassword()
    setUser(null)
    setToken(null)
  }

  const value = useMemo(
    () => ({
      user,
      token,
      loading,
      login,
      logout,
      refreshAuth,
    }),
    [user, token, loading],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export const useAuth = () => {
  const context = useContext(AuthContext)
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider')
  }
  return context
}
