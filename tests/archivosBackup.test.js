import { test } from 'node:test'
import assert from 'node:assert/strict'
import { aBorrar, baseDeHost, leerNombre, nombreBackup } from '../utils/archivosBackup.js'

const BASE = 'ep-prueba-123456'
const AHORA = new Date(2027, 1, 4, 13, 0, 0) // 4/2/2027

// Un backup por día desde `desde`, `dias` días, de `base`
function diarios(desde, dias, base = BASE) {
    const [a, m, d] = desde.split('-').map(Number)
    return Array.from({ length: dias }, (_, i) => nombreBackup(base, new Date(a, m - 1, d + i, 13, 0, 0)))
}
const rotar = (nombres, opciones = {}) => aBorrar(nombres, { base: BASE, ahora: AHORA, ...opciones })

test('la base sale del host: con o sin pooler es la misma; localhost es "local"', () => {
    assert.equal(baseDeHost('ep-prueba-123456-pooler.c-2.us-east-2.aws.neon.tech'), BASE)
    assert.equal(baseDeHost('ep-prueba-123456.c-2.us-east-2.aws.neon.tech'), BASE)
    assert.equal(baseDeHost('localhost'), 'local')
    assert.equal(baseDeHost('127.0.0.1'), 'local')
})

test('el nombre se arma y se lee', () => {
    const n = nombreBackup(BASE, new Date(2026, 10, 28, 13, 5, 9))
    assert.equal(n, 'nubio-ep-prueba-123456-2026-11-28_130509.dump.age')
    const l = leerNombre(n)
    assert.equal(l.base, BASE)
    assert.equal(l.mes, '2026-11')
    assert.equal(l.sello, '2026-11-28_130509')
    assert.equal(leerNombre('nubio-2026-11-28_130509.dump'), null)
})

test('con menos de 30, no borra nada', () => {
    assert.deepEqual(rotar(diarios('2027-01-10', 20)).borrar, [])
})

test('conserva los últimos 30 y el primero de cada uno de los últimos 12 meses', () => {
    const todos = diarios('2026-01-01', 400).filter((n) => leerNombre(n).fecha <= AHORA)
    const borrar = new Set(rotar(todos).borrar)
    const quedan = todos.filter((n) => !borrar.has(n))
    for (const n of todos.slice(-30)) assert.ok(quedan.includes(n), n)
    assert.equal(quedan.filter((n) => /-01_130000/.test(n)).length, 12)
    assert.ok(quedan.length <= 30 + 12)
})

test('los de fecha futura no cuentan ni se borran, y no hacen borrar los reales (Case, A1)', () => {
    const reales = diarios('2027-01-06', 30) // del 6/1 al 4/2: 30, ninguno sobra
    const futuros = diarios('2099-01-01', 40)
    const { borrar, futuros: avisados } = rotar([...reales, ...futuros])
    assert.equal(avisados.length, 40)
    assert.deepEqual(borrar, [])
})

test('el de esta corrida se conserva siempre', () => {
    const viejos = diarios('2027-01-01', 35)
    const deHoy = viejos[0]
    assert.ok(!rotar(viejos, { diarios: 3, mensuales: 0, conservar: deHoy }).borrar.includes(deHoy))
})

test('los de otra base, los viejos sin cifrar y otros archivos no se tocan (Case, M4)', () => {
    const propios = diarios('2026-12-01', 40)
    const ajenos = diarios('2026-01-01', 60, 'local')
    const otros = ['nubio-2026-01-01_130000.dump', 'otra-cosa.dump.age', `${propios[0]}.parcial`]
    const { borrar } = rotar([...propios, ...ajenos, ...otros])
    assert.ok(borrar.length > 0)
    assert.ok(borrar.every((n) => leerNombre(n)?.base === BASE))
})

test('las líneas propias de Neon (pg_attver) se reconocen, y nada más', async () => {
    const { esLineaDeNeon } = await import('../utils/archivosBackup.js')
    assert.ok(esLineaDeNeon('ALTER TABLE ONLY public.cuentas ALTER COLUMN id SET (pg_attver=51090256);'))
    assert.ok(esLineaDeNeon('ALTER TABLE ONLY public.users ALTER COLUMN token_version SET (pg_attver=43074728);'))
    assert.ok(!esLineaDeNeon('ALTER TABLE ONLY public.users ALTER COLUMN id SET DEFAULT nextval(\'public.users_id_seq\'::regclass);'))
    assert.ok(!esLineaDeNeon('CREATE TABLE public.cuentas ('))
    // Un dato de una tabla (COPY, separado por tabulaciones) nunca coincide
    assert.ok(!esLineaDeNeon('12\tALTER TABLE ONLY x ALTER COLUMN y SET (pg_attver=1);\totro'))
})

test('el filtro no saca nada dentro de los datos de un COPY (Case, B3)', async () => {
    const { crearFiltroNeon } = await import('../utils/archivosBackup.js')
    const filtro = crearFiltroNeon()
    const linea = 'ALTER TABLE ONLY public.x ALTER COLUMN y SET (pg_attver=1);'
    const sql = ['CREATE TABLE public.x (y text);', linea, 'COPY public.x (y) FROM stdin;', linea, '\\.', linea]
    assert.deepEqual(sql.map(filtro), [true, false, true, true, true, false])
})
