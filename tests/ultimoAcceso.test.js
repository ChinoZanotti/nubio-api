import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { registrarAcceso, reiniciarAccesos } from '../utils/ultimoAcceso.js'
import { avisarErroresCon } from '../utils/log.js'

// Base falsa: anota cada UPDATE (id y fecha) y puede fallar a pedido.
let updates
let fallar
const db = () => {
    const consulta = {
        where(filtro) { if (typeof filtro === 'object') this.id = filtro.id; return this },
        update(valores) {
            if (fallar) return Promise.reject(new Error('base caída'))
            updates.push({ id: this.id, ...valores })
            return Promise.resolve(1)
        },
    }
    return consulta
}

beforeEach(() => {
    reiniciarAccesos()
    updates = []
    fallar = false
})

test('anota el día la primera vez y no vuelve a escribir en el mismo día', async () => {
    assert.equal(await registrarAcceso(db, 7, '2027-01-02'), 1)
    assert.equal(await registrarAcceso(db, 7, '2027-01-02'), false)
    assert.equal(await registrarAcceso(db, 7, '2027-01-02'), false)
    assert.deepEqual(updates, [{ id: 7, ultimo_acceso: '2027-01-02' }])
})

test('al día siguiente vuelve a escribir', async () => {
    await registrarAcceso(db, 7, '2027-01-02')
    await registrarAcceso(db, 7, '2027-01-03')
    assert.deepEqual(updates.map((u) => u.ultimo_acceso), ['2027-01-02', '2027-01-03'])
})

test('cada usuario por separado', async () => {
    await registrarAcceso(db, 7, '2027-01-02')
    await registrarAcceso(db, 8, '2027-01-02')
    assert.deepEqual(updates.map((u) => u.id), [7, 8])
})

test('dos pedidos juntos escriben una sola vez', async () => {
    await Promise.all([registrarAcceso(db, 7, '2027-01-02'), registrarAcceso(db, 7, '2027-01-02')])
    assert.equal(updates.length, 1)
})

test('un id que no es entero no escribe', async () => {
    for (const id of [undefined, null, '7', 1.5]) assert.equal(await registrarAcceso(db, id, '2027-01-02'), false)
    assert.equal(updates.length, 0)
})

test('si la base falla, no tira, y pausa el registro de TODOS 10 minutos', async () => {
    const avisos = []
    avisarErroresCon((contexto) => avisos.push(contexto))
    try {
        fallar = true
        const t0 = 1_000_000
        assert.equal(await registrarAcceso(db, 7, '2027-01-02', t0), false)
        assert.deepEqual(avisos, ['registrar último acceso'])
        fallar = false
        // Dentro de la pausa: ni ese usuario ni otro intentan (Case, B3)
        assert.equal(await registrarAcceso(db, 7, '2027-01-02', t0 + 60_000), false)
        assert.equal(await registrarAcceso(db, 8, '2027-01-02', t0 + 60_000), false)
        assert.equal(updates.length, 0)
        assert.equal(avisos.length, 1)
        // Pasada la pausa: los dos escriben
        assert.equal(await registrarAcceso(db, 7, '2027-01-02', t0 + 10 * 60_000 + 1), 1)
        assert.equal(await registrarAcceso(db, 8, '2027-01-02', t0 + 10 * 60_000 + 1), 1)
        assert.equal(updates.length, 2)
    } finally {
        avisarErroresCon(null)
    }
})
