// Entorno de prueba (staging, diciembre de 2026): otra API, otra base y otros
// sitios, para probar un cambio antes de que llegue a los clientes. Detalle y
// paso a paso en docs/entorno-de-prueba.md del frontend.
//
//   ENTORNO=prueba        solo en el servicio de prueba de Render. Sin ella
//                         (o con cualquier otro valor), es producción.
//   CORREOS_PERMITIDOS    con ENTORNO=prueba: a quién se le puede mandar un
//                         correo. Direcciones o dominios ("@estudio.com"),
//                         separados por coma. A cualquier otra dirección no
//                         sale nada.
//
// Por qué la lista: el panel de prueba deja dar de alta una cuenta con
// cualquier correo. Si alguien prueba con el de un cliente real, el cliente
// recibiría un correo de Nubio con un link que no le sirve. Y la cuenta de
// Resend es la misma de producción: cada correo de prueba gasta del cupo
// diario de los clientes.
//
// Además, la base de prueba lleva una marca (la tabla entorno_prueba, la crea
// scripts/preparar-prueba.js). La API de prueba no arranca sin ella: si en
// Render se pegara la URL de producción por error, la API de prueba (con
// código sin probar) escribiría en los datos de los clientes.

export const TABLA_MARCA_PRUEBA = 'entorno_prueba'

export const esPrueba = () => process.env.ENTORNO === 'prueba'

// Para los textos: "Nubio (API de prueba)", "3 errores en producción"
export const nombreEntorno = () => (esPrueba() ? 'prueba' : 'producción')

// La lista de CORREOS_PERMITIDOS, en minúsculas y sin vacíos
export function listaPermitidos(texto = process.env.CORREOS_PERMITIDOS) {
    return String(texto ?? '')
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
}

// ¿Se le puede mandar un correo a `email` desde el entorno de prueba? Una
// entrada que empieza con "@" es un dominio entero; si no, la dirección exacta.
export function correoPermitido(email, lista = listaPermitidos()) {
    const e = String(email ?? '').trim().toLowerCase()
    const arroba = e.lastIndexOf('@')
    if (arroba < 1) return false
    const dominio = e.slice(arroba)
    return lista.some((p) => (p.startsWith('@') ? dominio === p : e === p))
}

// ¿La base tiene la marca de prueba?
export async function esBaseDePrueba(db) {
    const { rows } = await db.raw('SELECT to_regclass(?) AS tabla', [`public.${TABLA_MARCA_PRUEBA}`])
    return Boolean(rows[0]?.tabla)
}

// Dominios de correo gratuitos: uno de estos en CORREOS_PERMITIDOS dejaría
// pasar a cualquiera (Case, B5). Para esas direcciones, la dirección exacta.
const DOMINIOS_PUBLICOS = new Set(['@gmail.com', '@googlemail.com', '@hotmail.com', '@outlook.com', '@live.com', '@yahoo.com', '@icloud.com', '@proton.me', '@protonmail.com'])

// Falla cerrado si la configuración no cierra (Case, M1): con ENTORNO mal
// escrita o sin definir, la API de prueba arrancaría como producción, sin
// ninguna de sus protecciones. Las direcciones de los sitios de prueba llevan
// "prueba" en el nombre (docs/entorno-de-prueba.md): si las URL son de prueba,
// ENTORNO tiene que serlo, y al revés (en Render). Tira con el motivo.
export function comprobarConfiguracionEntorno(env = process.env) {
    const urlsDePrueba = /prueba/i.test(`${env.FRONTEND_URL ?? ''},${env.ADMIN_FRONTEND_URL ?? ''}`)
    if (urlsDePrueba && !esPrueba()) {
        throw new Error('FRONTEND_URL o ADMIN_FRONTEND_URL son de prueba, pero ENTORNO no es "prueba".')
    }
    if (esPrueba() && env.RENDER && !urlsDePrueba) {
        throw new Error('ENTORNO es "prueba", pero FRONTEND_URL y ADMIN_FRONTEND_URL no son de prueba.')
    }
    if (esPrueba()) {
        const publicos = listaPermitidos(env.CORREOS_PERMITIDOS).filter((p) => DOMINIOS_PUBLICOS.has(p))
        if (publicos.length > 0) {
            throw new Error(`CORREOS_PERMITIDOS no puede tener dominios de correo gratuitos enteros (${publicos.join(', ')}): poné las direcciones exactas.`)
        }
    }
}

// ¿La base es la de este entorno? En los dos sentidos (Case, M2): la API de
// prueba no trabaja sobre producción, y producción no trabaja sobre la base
// de prueba (los clientes escribirían sus datos ahí). Devuelve el problema,
// o null si está bien.
export async function baseDeOtroEntorno(db) {
    const marcada = await esBaseDePrueba(db)
    if (marcada === esPrueba()) return null
    return marcada
        ? `La base es la de PRUEBA (tiene la tabla ${TABLA_MARCA_PRUEBA}) y ENTORNO no es "prueba".`
        : `ENTORNO es "prueba" y la base no tiene la tabla ${TABLA_MARCA_PRUEBA}: ¿es producción?`
}

// Para los scripts que escriben (Case, B1): corta antes de tocar nada si la
// base no es la del entorno de la terminal (ENTORNO=prueba para la de prueba)
export async function asegurarBaseDelEntorno(db) {
    const problema = await baseDeOtroEntorno(db)
    if (!problema) return
    await db.destroy()
    throw new Error(`${problema} No se hace nada.`)
}
