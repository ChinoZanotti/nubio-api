// Log de errores sin datos personales.
//
// console.error(err) con un error de Postgres imprime TODAS sus propiedades,
// incluida `detail`, donde Postgres copia los datos que causaron el problema:
//   "Key (email)=(ana@estudio.com) already exists"
//   "Failing row contains (12, 7, ..., ACME SA, ...)"   <- titular, user_id
// Los logs de Render los ve cualquiera con acceso al dashboard y se guardan
// días: no son lugar para datos de clientes.
//
// Esto deja lo que sirve para investigar sin exponer a nadie:
// - code: el código de Postgres (23505 = unique, 23514 = check, ...);
// - constraint: el NOMBRE de la restricción que falló (no los valores);
// - message: el texto del error. Knex le antepone la consulta, pero con
//   $1, $2... y SIN los valores (verificado con pg). En casi todos los errores
//   de Postgres el mensaje tampoco trae datos (esos van en `detail`).
//
// Excepción (tercera revisión de Case, M1): los errores de TIPO DE DATO
// (códigos 22xxx: fecha inválida, número fuera de rango, texto que no es
// número...) repiten en el mensaje el valor rechazado:
//   el valor «99999» está fuera de rango para el tipo smallint
// Para esos, el mensaje se omite: el código ya dice qué clase de problema fue.
export function describirError(err) {
    if (!err) return 'error desconocido'
    const partes = []
    if (err.code) partes.push(`code=${err.code}`)
    if (err.constraint) partes.push(`constraint=${err.constraint}`)
    if (String(err.code ?? '').startsWith('22')) {
        partes.push('(mensaje omitido: los errores de tipo de dato incluyen el valor rechazado)')
    } else {
        partes.push(err.message ?? String(err))
    }
    return partes.join(' ')
}

// Quién recibe cada error, además del log: el aviso por correo
// (services/avisoErrores.js). Lo anota server.js al arrancar; los scripts y
// los tests no anotan a nadie. Va así, y no importando el aviso acá, porque
// el aviso usa services/correo.js, que a su vez usa registrarError.
let aviso = null
export function avisarErroresCon(fn) {
    aviso = fn
}

// `avisar: false`: va al log pero no al correo (errores del cliente, 4xx, que
// cualquiera puede provocar: middleware/errores.js).
export function registrarError(contexto, err, { avisar = true } = {}) {
    const descripcion = describirError(err)
    console.error(`${contexto}:`, descripcion)
    if (!avisar || !aviso) return
    try {
        aviso(contexto, descripcion)
    } catch {
        // el aviso nunca rompe a quien registra el error
    }
}
