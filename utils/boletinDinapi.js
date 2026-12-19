// Boletín diario de marcas de DINAPI, bajado de su API en vez de a mano.
//
// La página https://joaju.dinapi.gov.py/marcas ("Boletín de Recepción") no
// tiene un archivo para bajar: le pide a esta API el JSON de una fecha y arma
// el CSV en el navegador. Acá hacemos el mismo pedido y escribimos el CSV con
// el formato de siempre (el que lee scripts/importar-boletin.js).
//
// Es una API NO documentada (investigada el 19/12/2026): DINAPI puede
// cambiarla sin aviso, y lo que llega de afuera no es de confianza. Por eso,
// si una sola fila no tiene la forma esperada, se rechaza el día entero en vez
// de importar algo a medias. Las reglas se probaron contra los 112 boletines
// bajados a mano (15.253 filas): ninguna fila real las rompe.
import { celdaCsv, parsearLineaCsv } from './csv.js'

export const URL_API_DINAPI = 'https://joaju.dinapi.gov.py/api/'

export const ENCABEZADO_BOLETIN = 'Fecha,Expediente,Clase,Denominacion,Signo,Solicitante,Pais,Agente,Matricula,Tramite,Referencia'
// Map y no un objeto: con un objeto, un código "constructor" o "toString"
// encontraría lo heredado del prototipo y pasaría la lista blanca (Case, B1).
export const NOMBRE_POR_SIGNO = new Map([['M', 'Mixta'], ['D', 'Denominativa'], ['F', 'Figurativa'], ['T', 'Tridimensional'], ['S', 'Sonora']])
const TRAMITE_POR_TIPO = new Map([['REG', 'Registro de Marcas'], ['REN', 'Renovación de Marcas']])
const BOM = '\uFEFF'

// Los campos que usamos. Si DINAPI saca o renombra alguno, el día se rechaza.
const CAMPOS = ['fecha', 'FILE_NBR', 'clase', 'titulo', 'signo', 'owner', 'pais', 'agent', 'agentNbr', 'typ', 'referencia']

// Topes (Case, M2): un boletín real tiene unas 250 filas y pesa ~85 KB. Con
// mucho margen, pero sin dejar que una respuesta enorme llene la memoria (por
// ejemplo, si la API ignorara la fecha y devolviera la historia entera).
export const MAX_FILAS = 2000
export const MAX_BYTES = 5 * 1024 * 1024
const MAX_LARGO_AGENTE = 300
const MAX_LARGO_TEXTO = 1000 // denominación y titular: el importador pide menos

const ES_FECHA = /^\d{4}-\d{2}-\d{2}$/
const SOLO_CIFRAS = /^\d{0,20}$/
// Saltos de línea y otros caracteres de control: en un campo que va sin
// codificar al CSV partirían la fila en dos (Case, M1).
const CONTROL = /[\u0000-\u001F\u007F\u2028\u2029]/
// Al principio de una celda, Excel lo toma como fórmula (Case, B6).
const INICIO_DE_FORMULA = /^[=+\-@]/

// Una fecha aaaa-mm-dd que existe en el calendario (no 2026-02-30).
export function esFechaValida(fecha) {
    if (typeof fecha !== 'string' || !ES_FECHA.test(fecha)) return false
    const d = new Date(`${fecha}T00:00:00Z`)
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === fecha
}

export function urlBoletin(fecha) {
    if (!esFechaValida(fecha)) throw new Error(`Fecha inválida: ${mostrar(fecha)}`)
    return `${URL_API_DINAPI}solicitudes_principales_List_marcas?dateFrom=${fecha}&dateTo=${fecha}`
}

// Un valor de DINAPI dentro de un mensaje: corto y escapado, para que algo
// enorme o con saltos de línea no ensucie la consola ni los logs (Case, B3).
function mostrar(valor) {
    return JSON.stringify(String(valor).slice(0, 50))
}

const texto = (v) => (v == null ? '' : String(v))
const esEscalar = (v) => v === null || typeof v === 'string' || typeof v === 'number'

// Una fila del JSON → las 11 celdas del CSV diario, ya escritas.
// Denominación y Solicitante van URL-encoded, como en el CSV que se baja a
// mano: usan la misma codificación que encodeURIComponent (los paréntesis
// quedan sin codificar). Los demás campos van tal cual, por eso se validan
// más estrictos.
// Devuelve { celdas } o { error } si la fila no tiene la forma esperada.
export function celdasDeFila(fila, fecha) {
    if (fila === null || typeof fila !== 'object' || Array.isArray(fila)) {
        return { error: 'no es un objeto' }
    }
    const faltan = CAMPOS.filter((c) => !Object.hasOwn(fila, c))
    if (faltan.length > 0) return { error: `faltan los campos ${faltan.join(', ')}` }
    const raro = CAMPOS.find((c) => !esEscalar(fila[c]))
    if (raro) return { error: `${raro} no es texto ni número` }

    if (fila.fecha !== fecha) return { error: `trae la fecha ${mostrar(fila.fecha)} en vez de ${fecha}` }
    const expediente = texto(fila.FILE_NBR)
    if (!/^\d{1,20}$/.test(expediente)) return { error: `expediente inválido: ${mostrar(expediente)}` }
    const clase = Number(texto(fila.clase).trim())
    if (!Number.isInteger(clase) || clase < 1 || clase > 45) return { error: `clase inválida: ${mostrar(fila.clase)}` }
    const signo = NOMBRE_POR_SIGNO.get(fila.signo)
    if (!signo) return { error: `signo desconocido: ${mostrar(fila.signo)}` }
    const tramite = TRAMITE_POR_TIPO.get(fila.typ)
    if (!tramite) return { error: `trámite desconocido: ${mostrar(fila.typ)}` }
    if (!/^[A-Z]{2}$/.test(texto(fila.pais))) return { error: `país inválido: ${mostrar(fila.pais)}` }

    const agente = texto(fila.agent)
    if (agente.length > MAX_LARGO_AGENTE || CONTROL.test(agente) || INICIO_DE_FORMULA.test(agente)) {
        return { error: `agente inválido: ${mostrar(agente)}` }
    }
    if (!SOLO_CIFRAS.test(texto(fila.agentNbr))) return { error: `matrícula inválida: ${mostrar(fila.agentNbr)}` }
    if (!SOLO_CIFRAS.test(texto(fila.referencia))) return { error: `referencia inválida: ${mostrar(fila.referencia)}` }
    if (texto(fila.titulo).length > MAX_LARGO_TEXTO || texto(fila.owner).length > MAX_LARGO_TEXTO) {
        return { error: 'denominación o titular demasiado largos' }
    }

    return {
        celdas: [
            fecha,
            expediente,
            texto(fila.clase), // viene con espacios (" 5 "), igual que en el CSV
            encodeURIComponent(texto(fila.titulo)),
            signo,
            encodeURIComponent(texto(fila.owner)),
            texto(fila.pais),
            agente,
            texto(fila.agentNbr),
            tramite,
            texto(fila.referencia),
        ],
    }
}

// La respuesta entera de un día → las filas del CSV.
// Devuelve { filas } (vacío si DINAPI todavía no publicó ese día) o
// { error } con los motivos: en ese caso no hay que escribir nada.
export function procesarRespuesta(json, fecha) {
    if (!Array.isArray(json)) return { error: 'la respuesta no es una lista' }
    if (json.length > MAX_FILAS) return { error: `trae ${json.length} filas (un boletín tiene unas 250): ¿ignoró la fecha?` }
    const filas = []
    const errores = []
    const vistos = new Set()
    json.forEach((fila, i) => {
        const resultado = celdasDeFila(fila, fecha)
        if (resultado.error) {
            errores.push(`fila ${i + 1}: ${resultado.error}`)
        } else if (vistos.has(resultado.celdas[1])) {
            errores.push(`fila ${i + 1}: expediente ${resultado.celdas[1]} repetido`)
        } else {
            vistos.add(resultado.celdas[1])
            filas.push(resultado.celdas)
        }
    })
    if (errores.length > 0) {
        // Con 5 alcanza para ver el patrón; el resto suele ser lo mismo.
        const muestra = errores.slice(0, 5).join('; ')
        const resto = errores.length > 5 ? ` (y ${errores.length - 5} más)` : ''
        return { error: `${errores.length} de ${json.length} filas con otra forma: ${muestra}${resto}` }
    }
    return { filas }
}

// Con BOM y fin de línea \r\n, como el CSV de DINAPI: así el archivo queda
// idéntico byte a byte al que se baja a mano.
export function textoCsv(filas) {
    return BOM + [ENCABEZADO_BOLETIN, ...filas.map((c) => c.map(celdaCsv).join(','))].join('\r\n') + '\r\n'
}

function decodificar(valor) {
    try {
        return decodeURIComponent(valor)
    } catch {
        return valor
    }
}

// Para comparar dos boletines del mismo día no importa cómo se escribió cada
// celda, sino lo que dice: se decodifica Denominación y Solicitante, se sacan
// los espacios de los costados y el signo se compara sin mayúsculas (el CSV
// de DINAPI a veces trae "TRIDIMENSIONAL").
function normalizarCeldas(celdas) {
    return celdas.map((c, i) => {
        const valor = (i === 3 || i === 5 ? decodificar(c) : c).trim()
        return i === 4 ? valor.toLowerCase() : valor
    })
}

// Compara lo bajado de la API con un CSV que ya existe (el bajado a mano).
// Devuelve la lista de diferencias, vacía si dicen lo mismo.
export function compararConCsv(filasNuevas, textoCsvExistente) {
    const columnas = ENCABEZADO_BOLETIN.split(',')
    const diferencias = []

    const lineas = textoCsvExistente.replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim() !== '').slice(1)
    const existentes = new Map()
    lineas.forEach((linea, i) => {
        const celdas = parsearLineaCsv(linea)
        // +2: el encabezado y las filas contadas desde 1
        if (celdas.length !== columnas.length) diferencias.push(`fila ${i + 2} del CSV: tiene ${celdas.length} columnas`)
        else existentes.set(celdas[1].trim(), normalizarCeldas(celdas))
    })
    const nuevas = new Map(filasNuevas.map((c) => [c[1].trim(), normalizarCeldas(c)]))

    for (const [exp, celdas] of existentes) {
        const nueva = nuevas.get(exp)
        if (!nueva) {
            diferencias.push(`expediente ${exp}: está en el CSV y no en la API`)
            continue
        }
        celdas.forEach((valor, i) => {
            if (valor !== nueva[i]) {
                diferencias.push(`expediente ${exp}, ${columnas[i]}: CSV "${valor}", API "${nueva[i]}"`)
            }
        })
    }
    for (const exp of nuevas.keys()) {
        if (!existentes.has(exp)) diferencias.push(`expediente ${exp}: está en la API y no en el CSV`)
    }
    return diferencias
}

// Lee el cuerpo contando bytes: corta apenas pasa el tope, sin guardar el
// resto en memoria (Case, M2).
async function leerConTope(respuesta) {
    if (Number(respuesta.headers.get('content-length')) > MAX_BYTES) {
        throw new Error('la respuesta de DINAPI es demasiado grande')
    }
    const partes = []
    let total = 0
    for await (const parte of respuesta.body ?? []) {
        total += parte.length
        if (total > MAX_BYTES) throw new Error('la respuesta de DINAPI es demasiado grande')
        partes.push(parte)
    }
    return Buffer.concat(partes).toString('utf8')
}

// Hace el pedido. `pedir` es fetch; los tests le pasan uno falso.
// Devuelve el JSON; tira un error con un mensaje claro si algo falla.
export async function bajarBoletin(fecha, { pedir = fetch, esperaMs = 60_000 } = {}) {
    let respuesta
    try {
        // POST sin cuerpo: es lo que hace la página de DINAPI.
        // redirect: 'error': si DINAPI redirige a otro lugar (otro host, o
        // http sin cifrar), que falle y se revise a mano, en vez de aceptar lo
        // que responda el destino (Case, M3).
        respuesta = await pedir(urlBoletin(fecha), {
            method: 'POST',
            headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
            redirect: 'error',
            signal: AbortSignal.timeout(esperaMs),
        })
    } catch (err) {
        throw new Error(`DINAPI no respondió (${err.name === 'TimeoutError' ? 'tiempo agotado' : err.message})`, { cause: err })
    }
    if (!respuesta.ok) throw new Error(`DINAPI respondió ${respuesta.status}`)
    if (!(respuesta.headers.get('content-type') ?? '').includes('application/json')) {
        throw new Error('DINAPI no devolvió JSON')
    }
    let cuerpo
    try {
        cuerpo = await leerConTope(respuesta)
    } catch (err) {
        if (err.name === 'TimeoutError') throw new Error('DINAPI no respondió (tiempo agotado)', { cause: err })
        throw err
    }
    try {
        return JSON.parse(cuerpo)
    } catch (err) {
        throw new Error('DINAPI no devolvió JSON', { cause: err })
    }
}
