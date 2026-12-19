import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
    MAX_BYTES, bajarBoletin, celdasDeFila, compararConCsv, esFechaValida, procesarRespuesta, textoCsv, urlBoletin,
} from '../utils/boletinDinapi.js'
import { parsearLineaCsv } from '../utils/csv.js'

// Filas reales del 04/12/2026 (datos públicos de DINAPI), con la forma de la API.
const FECHA = '2026-12-04'
const filaApi = (cambios = {}) => ({
    FILE_SER: 2026, FILE_SEQ: 'PY', FILE_TYP: 'M', FILE_NBR: 26114885, fecha: FECHA,
    clase: ' 5 ', titulo: 'DIATRAZIN', signo: 'D', typ: 'REN', subtyp: 'MP', referencia: 1682020,
    MAIN_OWNER_PERSON_NBR: 14635, owner: 'Aktra S.a.', pais: 'PY', SERVICE_PERSON_NBR: 385,
    agent: 'Andrea Magali Achinelli Baez', agentNbr: 4552, ...cambios,
})
// La misma fila, como viene en el CSV que se baja a mano.
const LINEA_CSV = '2026-12-04,26114885, 5 ,DIATRAZIN,Denominativa,Aktra%20S.a.,PY,Andrea Magali Achinelli Baez,4552,Renovación de Marcas,1682020'

test('arma la URL con la fecha y rechaza una fecha mal escrita', () => {
    assert.equal(
        urlBoletin(FECHA),
        'https://joaju.dinapi.gov.py/api/solicitudes_principales_List_marcas?dateFrom=2026-12-04&dateTo=2026-12-04',
    )
    assert.throws(() => urlBoletin('2026-12-04&x=1'))
    assert.throws(() => urlBoletin('2026-02-30'))
})

test('esFechaValida acepta solo fechas que existen', () => {
    assert.ok(esFechaValida('2026-12-04'))
    assert.ok(!esFechaValida('2026-02-30'))
    assert.ok(!esFechaValida('2026-13-45'))
    assert.ok(!esFechaValida(20261204))
})

test('una fila de la API da las mismas celdas que el CSV bajado a mano', () => {
    assert.deepEqual(celdasDeFila(filaApi(), FECHA).celdas, parsearLineaCsv(LINEA_CSV))
})

test('codifica denominación y solicitante como el CSV de DINAPI', () => {
    const { celdas } = celdasDeFila(filaApi({ titulo: 'CU 24 HORAS', owner: 'Cooperativa De Crédito (coop), LLC & Co.' }), FECHA)
    assert.equal(celdas[3], 'CU%2024%20HORAS')
    assert.equal(celdas[5], 'Cooperativa%20De%20Cr%C3%A9dito%20(coop)%2C%20LLC%20%26%20Co.')
})

test('sin denominación (figurativa) y sin referencia (registro) quedan vacías', () => {
    const { celdas } = celdasDeFila(filaApi({ titulo: null, signo: 'F', typ: 'REG', referencia: null }), FECHA)
    assert.equal(celdas[3], '')
    assert.equal(celdas[4], 'Figurativa')
    assert.equal(celdas[9], 'Registro de Marcas')
    assert.equal(celdas[10], '')
})

test('rechaza la fila si falta un campo, cambia la fecha o aparece un código nuevo', () => {
    const { agent, ...sinAgente } = filaApi()
    assert.ok(agent)
    assert.match(celdasDeFila(sinAgente, FECHA).error, /agent/)
    assert.match(celdasDeFila(filaApi({ fecha: '2026-12-03' }), FECHA).error, /fecha/)
    assert.match(celdasDeFila(filaApi({ signo: 'X' }), FECHA).error, /signo/)
    assert.match(celdasDeFila(filaApi({ typ: 'OPO' }), FECHA).error, /trámite/)
    assert.match(celdasDeFila(filaApi({ FILE_NBR: '26-1' }), FECHA).error, /expediente/)
    assert.match(celdasDeFila(null, FECHA).error, /objeto/)
})

test('un código que existe en el prototipo de un objeto no pasa la lista blanca', () => {
    assert.match(celdasDeFila(filaApi({ typ: 'constructor' }), FECHA).error, /trámite/)
    assert.match(celdasDeFila(filaApi({ signo: '__proto__' }), FECHA).error, /signo/)
    assert.match(celdasDeFila(filaApi({ signo: 'toString' }), FECHA).error, /signo/)
})

test('rechaza lo que rompería el CSV o no es un dato posible', () => {
    // un salto de línea en un campo sin codificar partiría la fila en dos
    assert.match(celdasDeFila(filaApi({ agent: 'Juan\n2026-01-02,1, 1 ,X' }), FECHA).error, /agente/)
    assert.match(celdasDeFila(filaApi({ agent: '=HYPERLINK("x")' }), FECHA).error, /agente/)
    assert.match(celdasDeFila(filaApi({ agent: 'a'.repeat(301) }), FECHA).error, /agente/)
    assert.match(celdasDeFila(filaApi({ clase: ' 46 ' }), FECHA).error, /clase/)
    assert.match(celdasDeFila(filaApi({ clase: 'x' }), FECHA).error, /clase/)
    assert.match(celdasDeFila(filaApi({ pais: 'Paraguay' }), FECHA).error, /país/)
    assert.match(celdasDeFila(filaApi({ agentNbr: '4.552' }), FECHA).error, /matrícula/)
    assert.match(celdasDeFila(filaApi({ referencia: '1682020\r' }), FECHA).error, /referencia/)
    assert.match(celdasDeFila(filaApi({ owner: { nombre: 'x' } }), FECHA).error, /owner no es texto/)
    assert.match(celdasDeFila(filaApi({ titulo: 'x'.repeat(1001) }), FECHA).error, /largos/)
})

test('los valores raros salen cortos y escapados en el mensaje', () => {
    const { error } = celdasDeFila(filaApi({ signo: 'X\n'.repeat(100) }), FECHA)
    assert.ok(!error.includes('\n'))
    assert.ok(error.length < 100)
})

test('una sola fila con otra forma rechaza el día entero', () => {
    const r = procesarRespuesta([filaApi(), filaApi({ FILE_NBR: 2, signo: 'Z' })], FECHA)
    assert.equal(r.filas, undefined)
    assert.match(r.error, /1 de 2 filas/)
})

test('un expediente repetido o demasiadas filas rechazan el día', () => {
    assert.match(procesarRespuesta([filaApi(), filaApi()], FECHA).error, /repetido/)
    const muchas = Array.from({ length: 2001 }, (_, i) => filaApi({ FILE_NBR: i + 1 }))
    assert.match(procesarRespuesta(muchas, FECHA).error, /2001 filas/)
})

test('una respuesta que no es lista es un error; una lista vacía, un día sin publicar', () => {
    assert.match(procesarRespuesta({ mensaje: 'error' }, FECHA).error, /no es una lista/)
    assert.deepEqual(procesarRespuesta([], FECHA), { filas: [] })
})

test('el CSV escrito lo vuelve a leer igual, con BOM y encabezado', () => {
    const { filas } = procesarRespuesta([filaApi({ agent: 'Ramirez Gonzalez, Sergio' })], FECHA)
    const texto = textoCsv(filas)
    assert.ok(texto.startsWith('\uFEFFFecha,Expediente,'))
    assert.ok(texto.endsWith('\r\n'))
    const [, linea] = texto.replace(/^\uFEFF/, '').trim().split('\r\n')
    assert.deepEqual(parsearLineaCsv(linea), filas[0])
})

test('compararConCsv no ve diferencias entre la API y el CSV a mano del mismo día', () => {
    const { filas } = procesarRespuesta([filaApi()], FECHA)
    const csv = '\uFEFFFecha,Expediente\r\n' + LINEA_CSV.replace('Denominativa', 'DENOMINATIVA') + '\r\n'
    assert.deepEqual(compararConCsv(filas, csv), [])
})

test('compararConCsv avisa una fila mal formada del CSV en vez de romperse', () => {
    const { filas } = procesarRespuesta([filaApi()], FECHA)
    const csv = 'encabezado\n' + LINEA_CSV + '\nbasura\n'
    assert.deepEqual(compararConCsv(filas, csv), ['fila 3 del CSV: tiene 1 columnas'])
})

test('compararConCsv dice qué cambió y qué expedientes faltan de cada lado', () => {
    const { filas } = procesarRespuesta([filaApi({ owner: 'AKTRA S.A.' }), filaApi({ FILE_NBR: 26114887 })], FECHA)
    const csv = 'encabezado\n' + LINEA_CSV + '\n' + LINEA_CSV.replace('26114885', '26114999') + '\n'
    assert.deepEqual(compararConCsv(filas, csv), [
        'expediente 26114885, Solicitante: CSV "Aktra S.a.", API "AKTRA S.A."',
        'expediente 26114999: está en el CSV y no en la API',
        'expediente 26114887: está en la API y no en el CSV',
    ])
})

const respuestaJson = (datos, opciones = {}) =>
    new Response(JSON.stringify(datos), { headers: { 'content-type': 'application/json; charset=utf-8' }, ...opciones })

test('bajarBoletin hace un POST sin cuerpo, sin seguir redirecciones, y devuelve el JSON', async () => {
    let pedido
    const pedir = async (url, opciones) => {
        pedido = { url, opciones }
        return respuestaJson([filaApi()])
    }
    assert.deepEqual(await bajarBoletin(FECHA, { pedir }), [filaApi()])
    assert.equal(pedido.opciones.method, 'POST')
    assert.equal(pedido.opciones.body, undefined)
    assert.equal(pedido.opciones.redirect, 'error')
    assert.match(pedido.url, /dateFrom=2026-12-04/)
})

test('bajarBoletin da un error claro si DINAPI falla, no responde o no manda JSON', async () => {
    await assert.rejects(bajarBoletin(FECHA, { pedir: async () => respuestaJson([], { status: 502 }) }), /respondió 502/)
    await assert.rejects(bajarBoletin(FECHA, { pedir: async () => { throw new TypeError('fetch failed') } }), /no respondió \(fetch failed\)/)
    const timeout = Object.assign(new Error('x'), { name: 'TimeoutError' })
    await assert.rejects(bajarBoletin(FECHA, { pedir: async () => { throw timeout } }), /tiempo agotado/)
    const html = new Response('<html>Mantenimiento</html>', { headers: { 'content-type': 'text/html' } })
    await assert.rejects(bajarBoletin(FECHA, { pedir: async () => html }), /no devolvió JSON/)
    const roto = new Response('[{"fecha":', { headers: { 'content-type': 'application/json' } })
    await assert.rejects(bajarBoletin(FECHA, { pedir: async () => roto }), /no devolvió JSON/)
})

test('bajarBoletin corta una respuesta más grande que el tope, aunque no diga su tamaño', async () => {
    const grande = 'x'.repeat(MAX_BYTES + 1)
    const declarada = new Response(grande, { headers: { 'content-type': 'application/json', 'content-length': String(grande.length) } })
    await assert.rejects(bajarBoletin(FECHA, { pedir: async () => declarada }), /demasiado grande/)
    // Sin content-length: se cuenta mientras se lee.
    const sinLargo = new Response(new Blob([grande]).stream(), { headers: { 'content-type': 'application/json' } })
    await assert.rejects(bajarBoletin(FECHA, { pedir: async () => sinLargo }), /demasiado grande/)
})
