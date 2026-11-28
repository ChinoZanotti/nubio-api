// Los archivos de backup (scripts/backup.js; los lee también
// scripts/borrar-cuenta.js): cómo se llaman, qué se conserva y cómo saber si
// uno está cifrado. 28/11/2026, con la revisión de Case del cifrado.
//
// Nombre: nubio-<base>-aaaa-mm-dd_hhmmss.dump.age
// - <base> es el proyecto de Neon ("ep-algo-123456"), o "local": los backups de
//   una base de prueba nunca se mezclan con los de producción, ni en la rotación
//   ni en el control de borrar-cuenta (Case, M4).
// - La fecha es la hora local de la PC y ordena por fecha.
import { closeSync, openSync, readSync, statSync } from 'node:fs'

const NUEVO = /^nubio-([a-z0-9-]+?)-(\d{4})-(\d{2})-(\d{2})_(\d{2})(\d{2})(\d{2})\.dump\.age$/
// De antes del cifrado (nubio-aaaa-mm-dd_hhmmss.dump): solo para migrarlos
export const VIEJO = /^nubio-(\d{4}-\d{2}-\d{2}_\d{6})\.dump$/

const LOCALES = ['localhost', '127.0.0.1', '[::1]']

// De qué base es un host: "ep-algo-123456-pooler.c-2.us-east-2.aws.neon.tech" →
// "ep-algo-123456" (con o sin pooler es la misma base); localhost → "local".
export function baseDeHost(host) {
    if (LOCALES.includes(host)) return 'local'
    return host.split('.')[0].toLowerCase().replace(/-pooler$/, '').replace(/[^a-z0-9-]/g, '-')
}

const dos = (n) => String(n).padStart(2, '0')
// aaaa-mm-dd_hhmmss en hora local
export const sello = (d) => `${d.getFullYear()}-${dos(d.getMonth() + 1)}-${dos(d.getDate())}_${dos(d.getHours())}${dos(d.getMinutes())}${dos(d.getSeconds())}`

export const nombreBackup = (base, fechaOSello) =>
    `nubio-${base}-${typeof fechaOSello === 'string' ? fechaOSello : sello(fechaOSello)}.dump.age`

// { base, mes ('aaaa-mm'), sello, fecha (Date local) } o null si no es un backup nuevo
export function leerNombre(nombre) {
    const m = NUEVO.exec(nombre)
    if (!m) return null
    const [, base, a, mes, dia, h, mi, s] = m
    return { base, mes: `${a}-${mes}`, sello: `${a}-${mes}-${dia}_${h}${mi}${s}`, fecha: new Date(+a, +mes - 1, +dia, +h, +mi, +s) }
}

// Qué borrar de una lista de nombres. Solo mira los backups de `base`: los de
// otra base, los viejos sin cifrar y cualquier otro archivo no se tocan nunca.
// Conserva los últimos `diarios` y el primero de cada mes de los últimos
// `mensuales` meses (decisión de Carlos, 28/11/2026), y SIEMPRE `conservar`
// (el de esta corrida).
// Los de fecha futura (más de un día después de `ahora`) no cuentan para la
// rotación ni se borran: se devuelven aparte para avisar. Si no, unos pocos
// archivos con fecha 2099 (otra PC con la hora mal, una copia a mano, alguien
// con la cuenta de Google) ocuparían todos los lugares y harían borrar todos
// los backups reales (Case, A1). Devuelve { borrar, futuros }.
export function aBorrar(nombres, { base, diarios = 30, mensuales = 12, ahora = new Date(), conservar = null } = {}) {
    const limite = sello(new Date(ahora.getTime() + 24 * 60 * 60 * 1000))
    const deLaBase = nombres.map((n) => ({ n, l: leerNombre(n) })).filter((x) => x.l && x.l.base === base)
    const futuros = deLaBase.filter((x) => x.l.sello > limite).map((x) => x.n)
    const validos = deLaBase.filter((x) => x.l.sello <= limite).sort((x, y) => (x.l.sello < y.l.sello ? -1 : 1))
    const quedan = new Set(validos.slice(-diarios).map((x) => x.n))
    const primeroDelMes = new Map()
    for (const x of validos) if (!primeroDelMes.has(x.l.mes)) primeroDelMes.set(x.l.mes, x.n)
    for (const n of [...primeroDelMes.values()].slice(-mensuales)) quedan.add(n)
    if (conservar) quedan.add(conservar)
    return { borrar: validos.map((x) => x.n).filter((n) => !quedan.has(n)), futuros }
}

// Las líneas propias de Neon en un backup: Neon guarda en cada columna una
// opción `pg_attver`, pg_dump la copia, y un PostgreSQL normal no la reconoce:
// el CREATE TABLE que la trae falla entero. Se descubrió en la primera
// restauración de prueba de un backup de producción (28/11/2026). En una rama
// de Neon no hace falta sacarlas; en la PC, sí (scripts/restaurar-backup.js).
// Se compara la línea entera: un dato de una tabla (en un COPY, separado por
// tabulaciones) no puede tener esta forma exacta.
const PG_ATTVER = /^ALTER TABLE ONLY [^\t]+ ALTER COLUMN [^\t]+ SET \(pg_attver=\d+\);$/
export const esLineaDeNeon = (linea) => PG_ATTVER.test(linea)

// Un filtro de líneas con memoria: dentro de los datos de un COPY (desde
// "COPY ... FROM stdin;" hasta "\.") no saca nada, aunque una fila de una tabla
// de una sola columna tuviera justo ese texto (Case, B3). Devuelve una función
// que dice si cada línea se queda (true) o se saca (false).
export function crearFiltroNeon() {
    let enDatos = false
    return (linea) => {
        if (enDatos) {
            if (linea === '\\.') enDatos = false
            return true
        }
        if (/^COPY .+ FROM stdin;$/.test(linea)) {
            enDatos = true
            return true
        }
        return !esLineaDeNeon(linea)
    }
}

// ¿Es un archivo cifrado por age para una clave pública (X25519), completo y
// del tamaño esperado? Sin la clave privada no se puede saber si descifra
// bien (eso lo prueba la restauración de cada mes), pero sí descartar un
// archivo vacío, cortado, en claro o cifrado con contraseña (Case, B5).
// `tamanoOriginal`: si se conoce, el cifrado tiene que ser más grande.
export function estaCifrado(ruta, tamanoOriginal = 0) {
    let tamano
    try { tamano = statSync(ruta).size } catch { return false }
    if (tamano < 200 || tamano <= tamanoOriginal) return false
    const fd = openSync(ruta, 'r')
    try {
        const cabecera = Buffer.alloc(Math.min(1024, tamano))
        readSync(fd, cabecera, 0, cabecera.length, 0)
        const texto = cabecera.toString('latin1')
        return texto.startsWith('age-encryption.org/v1\n-> X25519 ') && texto.includes('\n--- ')
    } finally {
        closeSync(fd)
    }
}
