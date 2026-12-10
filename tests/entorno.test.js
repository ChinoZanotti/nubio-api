import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { esPrueba, nombreEntorno, listaPermitidos, correoPermitido, comprobarConfiguracionEntorno, baseDeOtroEntorno, asegurarBaseDelEntorno } from '../utils/entorno.js'
import { enviarCorreo, correosDePrueba } from '../services/correo.js'
import { armarTexto } from '../services/avisoErrores.js'

const GUARDADAS = ['ENTORNO', 'CORREOS_PERMITIDOS', 'RESEND_API_KEY', 'FRONTEND_URL', 'ADMIN_FRONTEND_URL', 'RENDER']
let antes
beforeEach(() => {
    antes = Object.fromEntries(GUARDADAS.map((k) => [k, process.env[k]]))
    correosDePrueba.length = 0
})
afterEach(() => {
    for (const [k, v] of Object.entries(antes)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
    }
})

test('solo ENTORNO=prueba es prueba: cualquier otra cosa es producción', () => {
    for (const valor of [undefined, '', 'produccion', 'PRUEBA', 'staging']) {
        if (valor === undefined) delete process.env.ENTORNO
        else process.env.ENTORNO = valor
        assert.equal(esPrueba(), false, String(valor))
        assert.equal(nombreEntorno(), 'producción')
    }
    process.env.ENTORNO = 'prueba'
    assert.equal(esPrueba(), true)
    assert.equal(nombreEntorno(), 'prueba')
})

test('la lista de permitidos: direcciones exactas y dominios enteros', () => {
    const lista = listaPermitidos(' Ana@Estudio.com , @nubio.com.py,, ')
    assert.deepEqual(lista, ['ana@estudio.com', '@nubio.com.py'])
    assert.equal(correoPermitido('ANA@estudio.com', lista), true)
    assert.equal(correoPermitido('carlos@nubio.com.py', lista), true)
    // otra persona del mismo dominio, un subdominio o un dominio que termina igual: no
    assert.equal(correoPermitido('beto@estudio.com', lista), false)
    assert.equal(correoPermitido('x@sub.nubio.com.py', lista), false)
    assert.equal(correoPermitido('x@otronubio.com.py', lista), false)
    // una dirección que "contiene" la permitida tampoco
    assert.equal(correoPermitido('ana@estudio.com@otro.com', lista), false)
    for (const raro of ['', null, undefined, 'sin-arroba', '@nubio.com.py']) {
        assert.equal(correoPermitido(raro, lista), false, String(raro))
    }
    // sin lista, nadie
    assert.equal(correoPermitido('ana@estudio.com', []), false)
})

test('en prueba, un correo fuera de la lista no sale (ni a Resend ni a la consola)', async () => {
    process.env.ENTORNO = 'prueba'
    process.env.CORREOS_PERMITIDOS = '@nubio.com.py'
    process.env.RESEND_API_KEY = 're_prueba'
    const r = await enviarCorreo(
        { para: 'cliente@real.com', asunto: 'Hola', texto: 't', html: '<p>t</p>', tipo: 'activacion' },
        { fetchImpl: () => assert.fail('no tiene que llamar a Resend') },
    )
    assert.deepEqual(r, { ok: false, motivo: 'no_permitido' })
    delete process.env.RESEND_API_KEY
    await enviarCorreo({ para: 'cliente@real.com', asunto: 'Hola', texto: 't', html: '', tipo: 'activacion' })
    assert.equal(correosDePrueba.length, 0)
})

test('en prueba, a uno de la lista sale con "[Prueba]" en el asunto', async () => {
    process.env.ENTORNO = 'prueba'
    process.env.CORREOS_PERMITIDOS = '@nubio.com.py'
    delete process.env.RESEND_API_KEY
    const r = await enviarCorreo({ para: 'carlos@nubio.com.py', asunto: 'Tu link', texto: 't', html: '', tipo: 'activacion' })
    assert.equal(r.ok, true)
    assert.equal(correosDePrueba[0].asunto, '[Prueba] Tu link')
})

test('en producción no hay lista ni prefijo', async () => {
    delete process.env.ENTORNO
    delete process.env.CORREOS_PERMITIDOS
    delete process.env.RESEND_API_KEY
    await enviarCorreo({ para: 'cliente@real.com', asunto: 'Tu link', texto: 't', html: '', tipo: 'activacion' })
    assert.equal(correosDePrueba[0].asunto, 'Tu link')
})

test('el aviso de errores dice de qué entorno es', () => {
    process.env.ENTORNO = 'prueba'
    assert.match(armarTexto([], 0, false), /Nubio \(API de prueba\)/)
    delete process.env.ENTORNO
    assert.match(armarTexto([], 0, false), /Nubio \(API de producción\)/)
})

test('la configuración tiene que cerrar: direcciones de prueba con ENTORNO=prueba, y al revés en Render', () => {
    delete process.env.ENTORNO
    delete process.env.RENDER
    // producción normal
    assert.doesNotThrow(() => comprobarConfiguracionEntorno({ FRONTEND_URL: 'https://app.nubio.com.py', ADMIN_FRONTEND_URL: 'https://panel.nubio.com.py' }))
    // ENTORNO mal escrito o sin definir en el servicio de prueba: no arranca
    for (const valor of [undefined, 'Prueba', 'prueba ']) {
        if (valor === undefined) delete process.env.ENTORNO
        else process.env.ENTORNO = valor
        assert.throws(() => comprobarConfiguracionEntorno({ FRONTEND_URL: 'https://nubio-web-prueba.onrender.com' }), /ENTORNO no es "prueba"/, String(valor))
    }
    // ENTORNO=prueba con las direcciones de producción, en Render: tampoco
    process.env.ENTORNO = 'prueba'
    assert.throws(() => comprobarConfiguracionEntorno({ RENDER: 'true', FRONTEND_URL: 'https://app.nubio.com.py' }), /no son de prueba/)
    assert.doesNotThrow(() => comprobarConfiguracionEntorno({ RENDER: 'true', FRONTEND_URL: 'https://nubio-web-prueba.onrender.com', CORREOS_PERMITIDOS: 'ana@gmail.com,@estudio.com' }))
    // en la PC (sin RENDER), prueba con localhost se permite
    assert.doesNotThrow(() => comprobarConfiguracionEntorno({ FRONTEND_URL: 'http://localhost:5173' }))
})

test('en prueba, la lista no acepta un dominio de correo gratuito entero', () => {
    process.env.ENTORNO = 'prueba'
    assert.throws(() => comprobarConfiguracionEntorno({ CORREOS_PERMITIDOS: 'ana@estudio.com, @Gmail.com' }), /@gmail\.com/)
    assert.doesNotThrow(() => comprobarConfiguracionEntorno({ CORREOS_PERMITIDOS: 'ana@gmail.com' }))
})

// Una base falsa: solo contesta si tiene la tabla de la marca
function baseFalsa(marcada) {
    const db = { destruida: false, raw: async () => ({ rows: [{ tabla: marcada ? 'entorno_prueba' : null }] }), destroy: async () => { db.destruida = true } }
    return db
}

test('la base tiene que ser la del entorno, en los dos sentidos', async () => {
    delete process.env.ENTORNO
    assert.equal(await baseDeOtroEntorno(baseFalsa(false)), null)
    assert.match(await baseDeOtroEntorno(baseFalsa(true)), /La base es la de PRUEBA/)
    process.env.ENTORNO = 'prueba'
    assert.equal(await baseDeOtroEntorno(baseFalsa(true)), null)
    assert.match(await baseDeOtroEntorno(baseFalsa(false)), /¿es producción\?/)
})

test('un script corta y cierra la conexión si la base es de otro entorno', async () => {
    delete process.env.ENTORNO
    const db = baseFalsa(true)
    await assert.rejects(() => asegurarBaseDelEntorno(db), /No se hace nada/)
    assert.equal(db.destruida, true)
    const buena = baseFalsa(false)
    await asegurarBaseDelEntorno(buena)
    assert.equal(buena.destruida, false)
})
