import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { enviarCorreo, enmascararCorreo, correosDePrueba } from '../services/correo.js'
import { escapar, correoRestablecer, correoActivacion, correoCuota, correoPasswordCambiada } from '../utils/plantillasCorreo.js'

const SIN_ESPERAS = { esperas: [0, 0, 0] }
const correo = { para: 'ana@estudio.com', asunto: 'Asunto', texto: 'Texto', html: '<p>Html</p>', tipo: 'prueba' }
let clave
beforeEach(() => { clave = process.env.RESEND_API_KEY; correosDePrueba.length = 0 })
afterEach(() => { if (clave === undefined) delete process.env.RESEND_API_KEY; else process.env.RESEND_API_KEY = clave })

// Un fetch falso que responde lo que le digan, en orden, y anota los pedidos
function fetchFalso(respuestas) {
    const pedidos = []
    const f = async (url, opciones) => {
        pedidos.push({ url, opciones, cuerpo: JSON.parse(opciones.body) })
        const r = respuestas.shift()
        if (r instanceof Error) throw r
        return { ok: r.status < 300, status: r.status, json: async () => r.cuerpo ?? {} }
    }
    f.pedidos = pedidos
    return f
}

test('sin clave y fuera de producción, no manda nada: lo guarda para las pruebas', async () => {
    delete process.env.RESEND_API_KEY
    const r = await enviarCorreo(correo, { fetchImpl: () => assert.fail('no tiene que llamar a Resend') })
    assert.deepEqual(r, { ok: true, id: 'prueba' })
    assert.equal(correosDePrueba.length, 1)
})

test('con clave, manda a Resend con la clave, el remitente y una clave de idempotencia', async () => {
    process.env.RESEND_API_KEY = 're_prueba'
    const f = fetchFalso([{ status: 200, cuerpo: { id: 'abc' } }])
    const r = await enviarCorreo(correo, { fetchImpl: f, ...SIN_ESPERAS })
    assert.deepEqual(r, { ok: true, id: 'abc' })
    const [{ url, opciones, cuerpo }] = f.pedidos
    assert.equal(url, 'https://api.resend.com/emails')
    assert.equal(opciones.headers.Authorization, 'Bearer re_prueba')
    assert.ok(opciones.headers['Idempotency-Key'])
    assert.deepEqual(cuerpo.to, ['ana@estudio.com'])
    assert.match(cuerpo.from, /avisos@nubio\.com\.py/)
})

test('reintenta ante un 5xx o un corte, con la MISMA clave de idempotencia', async () => {
    process.env.RESEND_API_KEY = 're_prueba'
    const f = fetchFalso([{ status: 503 }, new TypeError('fetch failed'), { status: 200, cuerpo: { id: 'ok' } }])
    const r = await enviarCorreo(correo, { fetchImpl: f, ...SIN_ESPERAS })
    assert.equal(r.ok, true)
    assert.equal(f.pedidos.length, 3)
    assert.equal(new Set(f.pedidos.map((p) => p.opciones.headers['Idempotency-Key'])).size, 1)
})

test('un 4xx que no es el límite no se reintenta (clave mala, dirección rechazada)', async () => {
    process.env.RESEND_API_KEY = 're_prueba'
    const f = fetchFalso([{ status: 422 }])
    const r = await enviarCorreo(correo, { fetchImpl: f, ...SIN_ESPERAS })
    assert.deepEqual(r, { ok: false, motivo: 'HTTP 422' })
    assert.equal(f.pedidos.length, 1)
})

test('el 429 (límite de Resend) sí se reintenta, y si nunca sale devuelve el motivo', async () => {
    process.env.RESEND_API_KEY = 're_prueba'
    const f = fetchFalso([{ status: 429 }, { status: 429 }, { status: 429 }])
    const r = await enviarCorreo(correo, { fetchImpl: f, ...SIN_ESPERAS })
    assert.deepEqual(r, { ok: false, motivo: 'HTTP 429' })
    assert.equal(f.pedidos.length, 3)
})

test('el correo enmascarado deja la primera letra y el dominio', () => {
    assert.equal(enmascararCorreo('carlos@estudio.com'), 'c***@estudio.com')
})

test('las plantillas escapan lo que viene de datos en el HTML', () => {
    assert.equal(escapar('<script>"x"&\''), '&lt;script&gt;&quot;x&quot;&amp;&#39;')
    const { html, texto } = correoActivacion({ nombre: '<img src=x onerror=alert(1)>', link: 'https://app.nubio.com.py/activar#t=abc', vence: new Date() })
    assert.ok(!html.includes('<img'))
    assert.ok(html.includes('&lt;img'))
    assert.ok(texto.includes('https://app.nubio.com.py/activar#t=abc'))
})

test('las plantillas no traen nada externo (imágenes, estilos) y siempre texto y HTML', () => {
    const vence = new Date()
    for (const { asunto, texto, html } of [
        correoRestablecer({ nombre: 'Ana', link: 'https://app.nubio.com.py/activar#t=x', vence }),
        correoActivacion({ nombre: 'Ana', link: 'https://app.nubio.com.py/activar#t=x', vence }),
        correoPasswordCambiada({ nombre: 'Ana', cuando: vence }),
        correoCuota({ nombre: 'Ana', estado: 'vencida', pagadoHasta: '2026-12-10', dias: -2 }),
        correoCuota({ nombre: 'Ana', estado: 'por_vencer', pagadoHasta: '2026-12-10', dias: 3 }),
    ]) {
        assert.ok(asunto && texto && html)
        assert.ok(!/<img|<link|<script|url\(/i.test(html), asunto)
    }
})

test('el aviso de cuota no menciona montos', () => {
    const { texto } = correoCuota({ nombre: 'Ana', estado: 'por_vencer', pagadoHasta: '2026-12-10', dias: 3 })
    assert.ok(texto.includes('vence en 3 días, el 10/12/2026'))
    assert.ok(!/Gs\.|guaran/i.test(texto))
})

// Case, B6: sin clave, la consola solo si se pidió y nunca en producción
test('sin clave, sin CORREO_CONSOLA ni tests, o en Render: no escribe el correo, falla', async () => {
    delete process.env.RESEND_API_KEY
    const antes = { ctx: process.env.NODE_TEST_CONTEXT, consola: process.env.CORREO_CONSOLA, render: process.env.RENDER }
    try {
        delete process.env.NODE_TEST_CONTEXT
        delete process.env.CORREO_CONSOLA
        assert.deepEqual(await enviarCorreo(correo), { ok: false, motivo: 'sin_configurar' })
        process.env.CORREO_CONSOLA = 'si'
        process.env.RENDER = 'true'
        assert.deepEqual(await enviarCorreo(correo), { ok: false, motivo: 'sin_configurar' })
        assert.equal(correosDePrueba.length, 0)
    } finally {
        for (const [k, v] of [['NODE_TEST_CONTEXT', antes.ctx], ['CORREO_CONSOLA', antes.consola], ['RENDER', antes.render]]) {
            if (v === undefined) delete process.env[k]; else process.env[k] = v
        }
    }
})

test('restablecer: el que manda el equipo no dice "ignoralo" y ofrece el WhatsApp', () => {
    const datos = { nombre: 'Ana', link: 'https://app.nubio.com.py/activar#t=x', vence: new Date('2026-12-03T18:30:00Z') }
    const cliente = correoRestablecer(datos)
    const equipo = correoRestablecer({ ...datos, pedidoPor: 'equipo' })
    assert.match(cliente.texto, /ignorá este correo/)
    assert.doesNotMatch(equipo.texto, /ignor/)
    assert.match(equipo.texto, /El equipo de Nubio/)
    assert.match(equipo.texto, /wa\.me/)
    // La hora, en Paraguay (UTC-3 en diciembre)
    assert.match(cliente.texto, /el 03\/12\/2026 a las 15:30 \(hora de Paraguay\)/)
})

test('contraseña cambiada: dice cómo se cambió', () => {
    const cuando = new Date('2026-12-03T18:30:00Z')
    assert.match(correoPasswordCambiada({ nombre: 'Ana', cuando, como: 'mi_cuenta' }).texto, /desde Mi cuenta/)
    assert.match(correoPasswordCambiada({ nombre: 'Ana', cuando }).texto, /link de restablecimiento/)
})

test('los correos llevan la frase contra el phishing', () => {
    const { texto, html } = correoActivacion({ nombre: 'Ana', link: 'https://x', vence: new Date() })
    assert.match(texto, /nunca te pide tu contraseña/)
    assert.match(html, /nunca te pide tu contraseña/)
})
