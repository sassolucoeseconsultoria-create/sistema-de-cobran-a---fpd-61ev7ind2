migrate(
  (app) => {
    const collection = app.findCollectionByNameOrId('vendor_consolidations')

    const rule = "@request.auth.id != '' && @request.auth.role = 'ADM'"

    collection.listRule = rule
    collection.viewRule = rule
    collection.createRule = rule
    collection.updateRule = rule
    collection.deleteRule = rule

    app.save(collection)
  },
  (app) => {
    const collection = app.findCollectionByNameOrId('vendor_consolidations')

    // Reversão segura: sem regra pública; volta a acesso apenas de superusuários.
    collection.listRule = null
    collection.viewRule = null
    collection.createRule = null
    collection.updateRule = null
    collection.deleteRule = null

    app.save(collection)
  },
)
