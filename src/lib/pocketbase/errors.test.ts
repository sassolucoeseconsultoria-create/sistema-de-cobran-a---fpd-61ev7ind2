import { describe, it, expect } from 'vitest'
import { extractFieldErrors, getErrorMessage, getImportActionErrorMessage } from './errors'
import { ClientResponseError } from 'pocketbase'
import { formatPhoneNumber } from '@/pages/Admin'

describe('extractFieldErrors', () => {
  it('extracts standard PocketBase ClientResponseError data with message', () => {
    const error = new ClientResponseError({
      status: 400,
      response: {
        message: 'Failed to create record.',
        data: {
          email: {
            code: 'validation_not_unique',
            message: 'Email must be unique.',
          },
        },
      },
    })

    const result = extractFieldErrors(error)
    expect(result).toEqual({
      email: 'Este e-mail já está sendo utilizado por outro usuário.',
    })
  })

  it('maps username error to email if email does not have an error', () => {
    const error = {
      response: {
        data: {
          username: {
            code: 'validation_not_unique',
            message: 'Username must be unique.',
          },
        },
      },
    }

    const result = extractFieldErrors(error)
    expect(result).toEqual({
      email: 'Este e-mail já está sendo utilizado por outro usuário.',
    })
  })

  it('preserves existing email error if both email and username exist', () => {
    const error = {
      response: {
        data: {
          email: {
            message: 'Email must be unique.',
          },
          username: {
            message: 'Username must be unique.',
          },
        },
      },
    }

    const result = extractFieldErrors(error)
    expect(result.email).toBe('Este e-mail já está sendo utilizado por outro usuário.')
  })

  it('extracts errors from nested structures or plain string/array values', () => {
    const error = {
      data: {
        fone: { message: 'Formato inválido' },
        name: 'O nome é obrigatório',
        nested: {
          data: {
            role: { message: 'Perfil inválido' },
          },
        },
      },
    }

    const result = extractFieldErrors(error)
    expect(result.fone).toBe('Formato inválido')
    expect(result.name).toBe('O nome é obrigatório')
    expect(result.role).toBe('Perfil inválido')
  })

  it('handles real PocketBase 400 error structure with nested password and email errors', () => {
    const pbError = {
      data: {
        password: {
          code: 'validation_length_out_of_range',
          message: 'The length must be between 8 and 72.',
        },
        passwordConfirm: {
          code: 'validation_values_mismatch',
          message: 'Values must match.',
        },
        email: {
          code: 'validation_invalid_email',
          message: 'Invalid email format.',
        },
      },
      message: 'Failed to create record.',
      status: 400,
    }

    const result = extractFieldErrors(pbError)
    expect(result.password).toBe('A senha deve ter no mínimo 8 caracteres.')
    expect(result.passwordConfirm).toBe('As senhas digitadas não coincidem.')
    expect(result.email).toBe('Formato de e-mail inválido.')
  })

  it('handles validation_is_not_unique code translation', () => {
    const pbError = {
      data: {
        data: {
          custom_code: {
            code: 'validation_is_not_unique',
            message: 'Value must be unique.',
          },
        },
      },
    }

    const result = extractFieldErrors(pbError)
    expect(result.custom_code).toBe('Já existe um registro com este valor.')
  })

  it('extracts errors when err.data is empty object but err.response contains validation errors directly', () => {
    const error = {
      status: 400,
      data: {},
      response: {
        password: {
          code: 'validation_length_out_of_range',
          message: 'Must be at least 8 chars',
        },
        passwordConfirm: {
          code: 'validation_values_mismatch',
          message: "Values don't match",
        },
      },
    }

    const result = extractFieldErrors(error)
    expect(result.password).toBe('A senha deve ter no mínimo 8 caracteres.')
    expect(result.passwordConfirm).toBe('As senhas digitadas não coincidem.')
  })

  it('handles PocketBase 0.26.x validation response where password and passwordConfirm validation_values_mismatch are in err.response root with err.data empty', () => {
    const error = {
      status: 400,
      data: {},
      response: {
        password: { code: 'validation_values_mismatch', message: 'Values must match.' },
        passwordConfirm: { code: 'validation_values_mismatch', message: 'Values must match.' },
      },
    }

    const result = extractFieldErrors(error)
    expect(result.passwordConfirm).toBe('As senhas digitadas não coincidem.')
    expect(result.password).toBeUndefined()
  })

  it('extracts errors from originalError.data and cause.data fallbacks', () => {
    const errorOriginal = {
      status: 400,
      data: {},
      response: {},
      originalError: {
        data: {
          email: {
            code: 'validation_invalid_email',
            message: 'Invalid email',
          },
        },
      },
    }
    expect(extractFieldErrors(errorOriginal)).toEqual({
      email: 'Formato de e-mail inválido.',
    })

    const errorCause = {
      status: 400,
      data: {},
      cause: {
        data: {
          fone: {
            message: 'Telefone inválido',
          },
        },
      },
    }
    expect(extractFieldErrors(errorCause)).toEqual({
      fone: 'Telefone inválido',
    })
  })

  it('extracts errors when err.response is a native Response instance and validation data is lost across error properties (new fallback)', () => {
    const nativeResponse = new Response(JSON.stringify({ error: 'bad request' }), { status: 400 })
    const error = {
      name: 'ClientResponseError',
      status: 400,
      response: nativeResponse,
      data: {},
      customFieldBucket: {
        password: {
          code: 'validation_length_out_of_range',
          message: 'Password too short',
        },
        email: {
          code: 'validation_invalid_email',
          message: 'Invalid format',
        },
      },
    }

    const result = extractFieldErrors(error)
    expect(result.password).toBe('A senha deve ter no mínimo 8 caracteres.')
    expect(result.email).toBe('Formato de e-mail inválido.')
  })

  it('maps validation_values_mismatch on password to passwordConfirm exclusively with correct message', () => {
    const error = {
      status: 400,
      data: {
        password: {
          code: 'validation_values_mismatch',
          message: 'Values must match.',
        },
      },
    }

    const result = extractFieldErrors(error)
    expect(result.passwordConfirm).toBe('As senhas digitadas não coincidem.')
    expect(result.password).toBeUndefined()
  })

  it('maps validation_values_mismatch on passwordConfirm to passwordConfirm exclusively', () => {
    const error = {
      status: 400,
      data: {
        passwordConfirm: {
          code: 'validation_values_mismatch',
          message: 'Values must match.',
        },
      },
    }

    const result = extractFieldErrors(error)
    expect(result.passwordConfirm).toBe('As senhas digitadas não coincidem.')
    expect(result.password).toBeUndefined()
  })

  it('returns empty object for null or non-object errors', () => {
    expect(extractFieldErrors(null)).toEqual({})
    expect(extractFieldErrors(undefined)).toEqual({})
    expect(extractFieldErrors('simple string error')).toEqual({})
  })
})

describe('getErrorMessage', () => {
  it('returns combined field error messages when available without duplicates', () => {
    const error = {
      response: {
        data: {
          email: { message: 'E-mail inválido.' },
          name: { message: 'Nome obrigatório.' },
        },
      },
    }

    const msg = getErrorMessage(error)
    expect(msg).toContain('E-mail inválido.')
    expect(msg).toContain('Nome obrigatório.')
  })

  it('returns friendly message instead of generic PocketBase message when field errors are empty', () => {
    const error = {
      status: 400,
      message: 'Failed to create record.',
      data: {},
    }

    expect(getErrorMessage(error)).toBe('Erro de validação. Verifique os campos e tente novamente.')
  })

  it('falls back to custom error message when no field errors exist', () => {
    const error = new Error('Falha de conexão')
    expect(getErrorMessage(error)).toBe('Falha de conexão')
  })

  it('does not repeat redundant messages like Campo inválido. Failed to create record.', () => {
    const error = {
      status: 400,
      message: 'Failed to create record.',
      data: {
        passwordConfirm: {
          code: 'validation_values_mismatch',
          message: 'Values must match.',
        },
      },
    }

    const msg = getErrorMessage(error)
    expect(msg).toBe('As senhas digitadas não coincidem.')
    expect(msg).not.toContain('Failed to create record')
    expect(msg).not.toContain('Campo inválido')
  })
})

describe('getImportActionErrorMessage', () => {
  it('traduz falha de rede (status 0, Failed to fetch) em mensagem PT', () => {
    const error = new ClientResponseError({
      status: 0,
      originalError: new TypeError('Failed to fetch'),
    })
    const msg = getImportActionErrorMessage(error)
    expect(msg).toContain('Falha de conexão')
    expect(msg).toContain('Failed to fetch')
    expect(msg).not.toContain('Something went wrong')
  })

  it('distingue timeout de falha de rede (status 0, timeout no originalError)', () => {
    const error = new ClientResponseError({
      status: 0,
      originalError: new Error('Request timed out'),
    })
    const msg = getImportActionErrorMessage(error)
    expect(msg).toContain('tempo limite')
    expect(msg).not.toContain('internet')
    expect(msg).not.toContain('Something went wrong')
  })

  it('distingue abort de falha de rede (status 0, AbortError)', () => {
    const abortErr = new Error('The operation was aborted')
    abortErr.name = 'AbortError'
    const error = new ClientResponseError({ status: 0, originalError: abortErr })
    const msg = getImportActionErrorMessage(error)
    expect(msg).toContain('interrompida')
    expect(msg).not.toContain('Something went wrong')
  })

  it('traduz TypeError: Failed to fetch que chega como Error puro', () => {
    const msg = getImportActionErrorMessage(new TypeError('Failed to fetch'))
    expect(msg).toContain('Falha de conexão')
    expect(msg).not.toContain('Something went wrong')
  })

  it('traduz timeout que chega como Error puro', () => {
    const msg = getImportActionErrorMessage(new Error('The operation timed out'))
    expect(msg).toContain('tempo limite')
    expect(msg).not.toContain('Something went wrong')
  })

  it('traduz 400 genérico do servidor ("Something went wrong while processing your request.")', () => {
    const error = new ClientResponseError({
      status: 400,
      response: { message: 'Something went wrong while processing your request.' },
    })
    const msg = getImportActionErrorMessage(error)
    expect(msg).toContain('O servidor não conseguiu processar a gravação')
    expect(msg).toContain('erro 400')
    expect(msg).not.toContain('Something went wrong')
  })

  it('traduz texto cru de proxy kill em Error puro (mensagem da parte já montada)', () => {
    const msg = getImportActionErrorMessage(
      new Error(
        'Falha na parte 3 de 8 da gravação (Móvel) — Motivo: Something went wrong while processing your request.',
      ),
    )
    expect(msg).toContain('Falha na parte 3 de 8')
    expect(msg).toContain('O servidor não conseguiu processar a gravação')
    expect(msg).not.toContain('Something went wrong')
  })

  it('mantém mensagem de negócio intacta (não é erro de rede)', () => {
    const msg = getImportActionErrorMessage(new Error('Falha na parte 2 de 5 da gravação (Móvel)'))
    expect(msg).toBe('Falha na parte 2 de 5 da gravação (Móvel)')
  })
})

describe('formatPhoneNumber', () => {
  it('formats landline numbers correctly', () => {
    expect(formatPhoneNumber('6133445566')).toBe('(61) 3344-5566')
  })

  it('formats cell phone numbers with 9 digits correctly', () => {
    expect(formatPhoneNumber('61987654321')).toBe('(61) 98765-4321')
  })

  it('handles partial input during typing', () => {
    expect(formatPhoneNumber('61')).toBe('(61')
    expect(formatPhoneNumber('619')).toBe('(61) 9')
    expect(formatPhoneNumber('619876')).toBe('(61) 9876')
    expect(formatPhoneNumber('6198765')).toBe('(61) 9876-5')
  })

  it('limits to 11 digits and removes non-digit characters', () => {
    expect(formatPhoneNumber('(61) 98765-4321 extra chars 999')).toBe('(61) 98765-4321')
    expect(formatPhoneNumber('')).toBe('')
  })
})
