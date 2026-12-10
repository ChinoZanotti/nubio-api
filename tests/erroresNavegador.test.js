import { test } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { leerReporte, crearHandlerErroresNavegador, sesionDelToken, parserErroresNavegador } from '../controllers/erroresNavegador.js'
import { manejarErrores } from '../middleware/errores.js'
import { avisarErroresCon } from '../utils/log.js'

test('se queda solo con lo que conoce y limpia el mensaje', () => {
    assert.deepEqual(
        leerReporte({ pantalla: 'alertas', tipo: 'pantalla', version: 'a1e6c9f', mensaje: "Cannot read properties of undefined (reading 'denominacion')", usuario: 'ana' }),
        { pantalla: 'alertas', tipo: 'pantalla', version: 'a1e6c9f', mensaje: "Cannot read properties of undefined (reading '…')" },
    )
    // rutas de las pantallas sin menú
    assert.equal(leerReporte({ pantalla: '/login' }).pantalla, '/login')
    assert.equal(leerReporte({ pantalla: '/cuentas/12' }).pantalla, '/cuentas/12')
})

test('nunca acepta una URL ni texto libre como pantalla (el link de activación lleva el token)', () => {
    for (const pantalla of ['/activar#t=abc123', 'https://app.nubio.com.py/x', '/olvide?email=ana@x.com', 'a'.repeat(100), 'Alertas', 42, null]) {
        assert.equal(leerReporte({ pantalla }).pantalla, 'otra', String(pantalla))
    }
})

test('tipo, versión y mensaje inválidos o raros', () => {
    const r = leerReporte({ tipo: 'otra cosa', version: '<script>', mensaje: { a: 1 } })
    assert.deepEqual(r, { pantalla: 'otra', tipo: 'error', version: 'desconocida', mensaje: 'sin mensaje' })
    assert.equal(leerReporte(null).mensaje, 'sin mensaje')
    // una sola línea, sin direcciones, con tope
    assert.equal(leerReporte({ mensaje: 'línea 1\nlínea 2 de ana@estudio.com' }).mensaje, 'línea 1 línea 2 de <correo>')
    assert.equal(leerReporte({ mensaje: 'x'.repeat(5000) }).mensaje.length, 300)
})

test('sin URL ajenas en el mensaje (el correo no lleva links que eligió un cliente)', () => {
    assert.equal(leerReporte({ mensaje: 'falla la base, ver https://otro.example/arreglo?x=1' }).mensaje, 'falla la base, ver <url>')
    assert.equal(leerReporte({ mensaje: 'URL constructor: http://app.nubio.com.py/activar#t=abc is not a valid URL.' }).mensaje,
        'URL constructor: <url> is not a valid URL.')
    // los errores minificados de React se quedan: dicen qué pasó
    assert.equal(leerReporte({ mensaje: 'Minified React error #31; visit https://react.dev/errors/31?args[]=x' }).mensaje,
        'Minified React error #31; visit https://react.dev/errors/31?args[]=x')
})

test('una comilla que no cierra se lleva lo que sigue (el navegador manda hasta 1000)', () => {
    assert.equal(leerReporte({ mensaje: "Unexpected token in 'ana perez, cliente de" }).mensaje, "Unexpected token in '…")
    // limpia antes de cortar: un dato entre comillas que cruza el carácter 300 no queda a medias
    const largo = `${'x'.repeat(290)} 'dato de un cliente que sigue más allá del tope' fin`
    assert.ok(!leerReporte({ mensaje: largo }).mensaje.includes('dato'))
})

function llamar(handler, { body, token } = {}) {
    let codigo
    const res = { status(c) { codigo = c; return this }, end() { return this } }
    handler({ body, headers: token ? { authorization: `Bearer ${token}` } : {} }, res)
    return codigo
}

test('con sesión va al aviso por correo; sin sesión, solo al log', (t) => {
    t.mock.method(console, 'error', () => {})
    const avisos = []
    avisarErroresCon((contexto, descripcion) => avisos.push({ contexto, descripcion }))
    try {
        const handler = crearHandlerErroresNavegador({ app: 'app', quien: sesionDelToken((tk) => (tk === 'bueno' ? 'cuenta 7' : null)) })
        const cuerpo = { pantalla: 'alertas', tipo: 'pantalla', version: 'a1e6c9f', mensaje: 'boom' }
        assert.equal(llamar(handler, { body: cuerpo, token: 'bueno' }), 204)
        assert.equal(llamar(handler, { body: cuerpo, token: 'falso' }), 204)
        assert.equal(llamar(handler, { body: cuerpo }), 204)
        assert.equal(avisos.length, 1)
        assert.equal(avisos[0].contexto, 'Navegador (app) alertas, pantalla')
        // dice de qué cuenta viene, por número
        assert.equal(avisos[0].descripcion, 'boom [versión a1e6c9f, cuenta 7]')
        // sin sesión queda en el log, marcado
        assert.ok(console.error.mock.calls.some((c) => String(c.arguments[1]).includes('sin sesión')))
    } finally {
        avisarErroresCon(null)
    }
})

test('de qué app viene lo dice la ruta, no el cuerpo', (t) => {
    t.mock.method(console, 'error', () => {})
    const avisos = []
    avisarErroresCon((contexto) => avisos.push(contexto))
    try {
        const handler = crearHandlerErroresNavegador({ app: 'panel', quien: () => 'operador 1' })
        llamar(handler, { body: { app: 'app', pantalla: 'cuentas' } })
        assert.deepEqual(avisos, ['Navegador (panel) cuentas, error'])
    } finally {
        avisarErroresCon(null)
    }
})

test('el cuerpo se lee con un tope de 2 kb', async (t) => {
    t.mock.method(console, 'error', () => {})
    const app = express()
    app.post('/e', parserErroresNavegador, crearHandlerErroresNavegador({ app: 'app', quien: () => null }))
    app.use(manejarErrores)
    const servidor = app.listen(0)
    try {
        const url = `http://127.0.0.1:${servidor.address().port}/e`
        const enviar = (mensaje) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mensaje }) })
        assert.equal((await enviar('x'.repeat(1000))).status, 204)
        assert.equal((await enviar('x'.repeat(5000))).status, 413)
    } finally {
        servidor.close()
    }
})
