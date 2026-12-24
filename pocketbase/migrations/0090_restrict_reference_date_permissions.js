migrate(
  (app) => {
    const collection = app.findCollectionByNameOrId('reference_date_permissions')

    collection.listRule = "@request.auth.id != ''"
    collection.viewRule = "@request.auth.id != ''"
    collection.createRule = "@request.auth.role = 'ADM'"
    collection.updateRule = "@request.auth.role = 'ADM'"
    collection.deleteRule = "@request.auth.role = 'ADM'"

    app.save(collection)
  },
  (app) => {
    const collection = app.findCollectionByNameOrId('reference_date_permissions')

    // Reversão segura: sem regra pública; volta a acesso apenas de superusuários.
    collection.listRule = null
    collection.viewRule = null
    collection.createRule = null
    collection.updateRule = null
    collection.deleteRule = null

    app.save(collection)
  },
)
