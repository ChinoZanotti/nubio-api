import { test } from 'node:test'
import assert from 'node:assert/strict'
import { crearAvisoErrores, VENTANA_MS, TOPE_DIARIO, paraCorreo, ventanaDespuesDe } from '../services/avisoErrores.js'
import { registrarError, avisarErroresCon } from '../utils/log.js'
import { manejarErrores } from '../middleware/errores.js'

// Reloj y temporizadores falsos: `avanzar(ms)` mueve el tiempo y dispara lo que toque.
function entorno({ inicio = Date.parse('2026-12-10T15:00:00Z'), reservar = null, esperaBaseMs = 20 } = {}) {
    let t = inicio
    let timers = []
    const enviados = []
    const aviso = crearAvisoErrores({
        para: 'dev@ejemplo.com',
        reservar,
        esperaBaseMs,
        enviar: async (correo) => { enviados.push(correo); return { ok: true } },
        ahora: () => t,
        programar: (fn, ms) => { const timer = { fn, cuando: t + ms }; timers.push(timer); return timer },
        cancelar: (timer) => { timers = timers.filter((x) => x !== timer) },
    })
    // Dispara cada temporizador a su hora (como el setTimeout real), no al final
    async function avanzar(ms) {
        const fin = t + ms
        for (;;) {
            const proximo = timers.filter((x) => x.cuando <= fin).sort((a, b) => a.cuando - b.cuando)[0]
            if (!proximo) break
            timers = timers.filter((x) => x !== proximo)
            t = Math.max(t, proximo.cuando)
            await proximo.fn()
        }
        t = fin
        await new Promise((r) => setImmediate(r)) // que termine el envío
    }
    return { aviso, enviados, avanzar }
}

test('el primer error sale enseguida, con el contexto y la descripción', async () => {
    const { aviso, enviados, avanzar } = entorno()
    aviso.anotar('GET /alertas', 'code=57P01 terminating connection')
    await avanzar(0)
    assert.equal(enviados.length, 1)
    const [c] = enviados
    assert.equal(c.para, 'dev@ejemplo.com')
    assert.equal(c.tipo, 'errores')
    assert.equal(c.asunto, 'Nubio: 1 error en producción')
    assert.match(c.texto, /GET \/alertas \(1 vez, 10\/12,? 12:00\)/)
    assert.match(c.texto, /code=57P01 terminating connection/)
    assert.equal(c.html, undefined) // solo texto plano
})

test('los que siguen esperan la ventana y van juntos, agrupados por contexto', async () => {
    const { aviso, enviados, avanzar } = entorno()
    aviso.anotar('GET /alertas', 'a')
    await avanzar(0)
    aviso.anotar('GET /alertas', 'a')
    aviso.anotar('GET /alertas', 'a')
    aviso.anotar('POST /marcas', 'b')
    await avanzar(VENTANA_MS - 1)
    assert.equal(enviados.length, 1, 'todavía no pasó la ventana')
    await avanzar(1)
    assert.equal(enviados.length, 2)
    assert.equal(enviados[1].asunto, 'Nubio: 3 errores en producción')
    assert.match(enviados[1].texto, /GET \/alertas \(2 veces, entre/)
    assert.match(enviados[1].texto, /POST \/marcas \(1 vez/)
})

test('pasada la ventana sin errores, el siguiente vuelve a salir enseguida', async () => {
    const { aviso, enviados, avanzar } = entorno()
    aviso.anotar('A', 'a')
    await avanzar(VENTANA_MS * 2)
    aviso.anotar('B', 'b')
    await avanzar(0)
    assert.equal(enviados.length, 2)
})

test(`tope de ${TOPE_DIARIO} correos por día; el último lo avisa; al otro día vuelve`, async () => {
    const { aviso, enviados, avanzar } = entorno({ inicio: Date.parse('2026-12-10T04:00:00Z') }) // 01:00 en Paraguay
    for (let i = 0; i < TOPE_DIARIO + 3; i++) {
        aviso.anotar(`error ${i}`, 'x')
        await aviso.vaciar() // sin esperar la ventana
    }
    assert.equal(enviados.length, TOPE_DIARIO)
    assert.match(enviados.at(-1).texto, /el último/)
    assert.doesNotMatch(enviados[0].texto, /el último/)
    await avanzar(24 * 60 * 60 * 1000)
    aviso.anotar('otro día', 'x')
    await avanzar(0)
    assert.equal(enviados.length, TOPE_DIARIO + 1)
})

test('si falla el propio aviso, no se vuelve a avisar (no hay bucle)', async () => {
    const { aviso, enviados, avanzar } = entorno()
    aviso.anotar('Correo (errores)', 'No se pudo mandar: HTTP 500')
    await avanzar(VENTANA_MS)
    assert.equal(enviados.length, 0)
})

test('vaciar() manda lo pendiente sin esperar la ventana (error que tira el proceso)', async () => {
    const { aviso, enviados, avanzar } = entorno()
    aviso.anotar('A', 'a')
    await avanzar(0)
    aviso.anotar('Error sin atrapar', 'boom')
    await aviso.vaciar()
    assert.equal(enviados.length, 2)
    assert.match(enviados[1].texto, /Error sin atrapar/)
    await avanzar(VENTANA_MS)
    assert.equal(enviados.length, 2, 'el temporizador de la ventana se canceló')
})

test('descripciones largas se cortan y los contextos de más se cuentan aparte', async () => {
    const { aviso, enviados, avanzar } = entorno()
    aviso.anotar('largo', 'x'.repeat(5000))
    for (let i = 0; i < 40; i++) aviso.anotar(`ruta ${i}`, 'y')
    await avanzar(0)
    const [c] = enviados
    assert.ok(!c.texto.includes('x'.repeat(501)))
    assert.match(c.texto, /Y 11 errores de otros contextos/)
    assert.equal(c.asunto, 'Nubio: 41 errores en producción')
})

test('registrarError avisa con la descripción limpia (sin detail de Postgres) y respeta avisar: false', (t) => {
    t.mock.method(console, 'error', () => {})
    const recibidos = []
    avisarErroresCon((contexto, descripcion) => recibidos.push({ contexto, descripcion }))
    try {
        const err = Object.assign(new Error('duplicate key'), { code: '23505', detail: 'Key (email)=(ana@estudio.com) already exists' })
        registrarError('POST /register', err)
        registrarError('GET /x', new Error('cliente'), { avisar: false })
        assert.equal(recibidos.length, 1)
        assert.equal(recibidos[0].contexto, 'POST /register')
        assert.doesNotMatch(recibidos[0].descripcion, /ana@estudio/)
    } finally {
        avisarErroresCon(null)
    }
})

test('un aviso que tira no rompe a quien registra el error', (t) => {
    t.mock.method(console, 'error', () => {})
    avisarErroresCon(() => { throw new Error('roto') })
    try {
        assert.doesNotThrow(() => registrarError('X', new Error('y')))
    } finally {
        avisarErroresCon(null)
    }
})

test('el manejador general avisa los 500, no los 4xx del cliente', (t) => {
    t.mock.method(console, 'error', () => {})
    const recibidos = []
    avisarErroresCon((contexto) => recibidos.push(contexto))
    const res = { status() { return this }, json() { return this } }
    try {
        manejarErrores(Object.assign(new Error('aborted'), { status: 400, type: 'request.aborted' }), { method: 'POST', path: '/marcas/bulk' }, res)
        manejarErrores(new Error('se rompió'), { method: 'GET', path: '/alertas' }, res)
        assert.deepEqual(recibidos, ['GET /alertas'])
    } finally {
        avisarErroresCon(null)
    }
})

test('M1: el tope se cuenta en la base y sobrevive a un reinicio', async () => {
    // la base dice que hoy ya salieron todos (otro proceso, antes de reiniciarse)
    const lleno = entorno({ reservar: async () => false })
    lleno.aviso.anotar('A', 'a')
    await lleno.aviso.vaciar()
    assert.equal(lleno.enviados.length, 0)

    // la base dice que este es el último del día: el correo lo avisa
    const ultimo = entorno({ reservar: async () => TOPE_DIARIO })
    ultimo.aviso.anotar('A', 'a')
    await ultimo.aviso.vaciar()
    assert.match(ultimo.enviados[0].texto, /el último/)
})

test('M1: si la base no contesta (o falla), el aviso sale igual con el contador en memoria', async () => {
    const colgada = entorno({ reservar: () => new Promise(() => {}), esperaBaseMs: 10 })
    colgada.aviso.anotar('Error sin atrapar', 'boom')
    await colgada.aviso.vaciar()
    assert.equal(colgada.enviados.length, 1)

    const caida = entorno({ reservar: async () => { throw new Error('ECONNREFUSED') } })
    caida.aviso.anotar('A', 'a')
    await caida.aviso.vaciar()
    assert.equal(caida.enviados.length, 1)
})

test('B1: al correo no van textos entre comillas ni direcciones', () => {
    assert.equal(
        paraCorreo(`code=ERR_INVALID_ARG_TYPE The "x" argument must be of type number. Received type string ('ana@estudio.c...')`),
        `code=ERR_INVALID_ARG_TYPE The "…" argument must be of type number. Received type string ('…')`,
    )
    assert.equal(paraCorreo('falló para ana@estudio.com.py hoy'), 'falló para <correo> hoy')
    assert.equal(paraCorreo('code=ECONNREFUSED connect ECONNREFUSED 127.0.0.1:5432'), 'code=ECONNREFUSED connect ECONNREFUSED 127.0.0.1:5432')
})

test('B2: la ventana crece con cada correo del día, hasta 4 horas', () => {
    assert.deepEqual([1, 2, 3, 4, 5, 10].map((n) => ventanaDespuesDe(n) / 60000), [30, 60, 120, 240, 240, 240])
})

test('B2: si cambia la causa dentro del mismo contexto, se ve también la última', async () => {
    const { aviso, enviados, avanzar } = entorno()
    aviso.anotar('GET /alertas', 'causa vieja')
    aviso.anotar('GET /alertas', 'causa nueva')
    await avanzar(0)
    assert.match(enviados[0].texto, /causa vieja\n {2}la última vez: causa nueva/)
})

test('I1: el contexto se corta a 120 caracteres', async () => {
    const { aviso, enviados, avanzar } = entorno()
    aviso.anotar('GET /' + 'a'.repeat(5000), 'x')
    await avanzar(0)
    assert.ok(!enviados[0].texto.includes('a'.repeat(121)))
})
