/**
 * 0087 — Habilita a referência 11/2026 no Controle de Apresentação.
 *
 * Contexto: a importação da referência 11/2026 gravou os dados normalmente
 * (fpd_records existem e foram reconsolidados), mas a coleção
 * `reference_date_permissions` não tinha registro para essa referência.
 * Regra do sistema: referência sem registro de permissão não aparece no
 * seletor — por isso o Painel de Lojas e as demais telas ficavam vazios.
 *
 * up:
 *  - Idempotente: se já existir registro com referente="11/2026", não faz nada.
 *  - Caso contrário, insere um registro com referente="11/2026" e
 *    adm/gerente/supervisor/coordenador todos true — espelhando a 10/2026,
 *    a referência anteriormente visível.
 *  - NÃO altera os registros de 08/2026, 09/2026 ou 10/2026.
 *
 * down: remove o registro criado para 11/2026 (apenas se ele foi criado por
 * esta migração, ou seja, se os quatro perfis estão true — sem apagar nada
 * caso a referência já existisse antes).
 */
migrate(
  (app) => {
    const REFERENTE = '11/2026'

    let existing = []
    try {
      existing = app.findRecordsByFilter(
        'reference_date_permissions',
        "referente = '" + REFERENTE + "'",
        '',
        1,
        0,
      )
    } catch (err) {
      console.log('[Migration 0087] Aviso ao buscar registro existente:', err)
    }

    if (existing.length > 0) {
      console.log('[Migration 0087] Registro para ' + REFERENTE + ' já existe — nada a fazer.')
      return
    }

    const record = new Record(app.findCollectionByNameOrId('reference_date_permissions'))
    record.set('referente', REFERENTE)
    record.set('adm', true)
    record.set('gerente', true)
    record.set('supervisor', true)
    record.set('coordenador', true)
    app.save(record)
    console.log('[Migration 0087] Registro de permissão criado para ' + REFERENTE + '.')
  },
  (app) => {
    // down: apenas remove o registro se os quatro perfis estão true
    // (estado criado por esta migração). Caso contrário, não mexe.
    try {
      const existing = app.findRecordsByFilter(
        'reference_date_permissions',
        "referente = '11/2026' && adm = true && gerente = true && supervisor = true && coordenador = true",
        '',
        1,
        0,
      )
      for (const rec of existing) {
        app.delete(rec)
      }
    } catch (err) {
      console.log('[Migration 0087] Aviso no down:', err)
    }
  },
)
