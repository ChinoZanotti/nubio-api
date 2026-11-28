// Backup de la base de producción con pg_dump (noviembre 2026), cifrado con
// age y con una copia fuera de la PC (28/11/2026, revisión de Case del
// backup, M4, y revisión de Case del cifrado).
//
//   npm run backup
//
// Qué hace: pg_dump → comprueba que se lea (pg_restore --list) → lo cifra con
// la clave PÚBLICA de age → borra la versión sin cifrar → rota → copia lo
// cifrado a la carpeta de afuera (Google Drive).
// En la PC solo está la clave pública: sirve para cifrar, no para descifrar.
// La privada la guarda el desarrollador fuera de la PC (gestor de contraseñas
// y papel). Así, quien entre a la PC o a la cuenta de Google ve archivos que no
// puede abrir, y la tarea programada no necesita ningún secreto para cifrar.
// La primera vez que corre con cifrado, cifra también los .dump viejos que
// haya en la carpeta y borra las versiones sin cifrar.
//
// Lee la configuración de un archivo FUERA del repo, para que la URL de Neon
// (con la contraseña) no quede nunca en git ni en el .env de desarrollo:
//   %USERPROFILE%\.nubio\backup.env   (o la ruta en NUBIO_BACKUP_ENV)
// con:
//   BACKUP_DATABASE_URL=postgresql://...neon.tech/...   (la del rol de solo lectura)
//   BACKUP_DIR=C:\Users\...\Backups\nubio               (opcional)
//   BACKUP_AGE_DESTINATARIO=age1...                     (la clave PÚBLICA de age; obligatoria)
//   BACKUP_COPIA_DIR=G:\Mi unidad\nubio-backups          (la carpeta de afuera; si falta, avisa)
//   BACKUP_CONSERVAR=30                                 (opcional, cuántos diarios guardar)
//   BACKUP_MENSUALES=12                                 (opcional, cuántos meses guardar el primero del mes)
//   PG_BIN=C:\Program Files\PostgreSQL\18\bin           (recomendado: la carpeta de pg_dump)
//   AGE_BIN=C:\...\age                                  (recomendado: la carpeta de age.exe)
// PG_BIN y AGE_BIN con la ruta completa: sin ellas, Windows busca el programa
// también en la carpeta actual, y un age.exe puesto ahí correría en su lugar
// (Case, B4).
//
// Paso a paso, programarlo y cómo restaurar: docs/backups.md.

import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, openSync, writeSync, closeSync, readFileSync, readdirSync, statSync, unlinkSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import tls from 'node:tls'
import { join, resolve, sep } from 'node:path'
import dotenv from 'dotenv'
import { aBorrar, baseDeHost, estaCifrado, nombreBackup, sello, VIEJO } from '../utils/archivosBackup.js'

// Cuántos backups puede borrar la rotación en una corrida. Con uno por día, lo
// normal es 0, 1 o 2. Más que esto es algo raro (archivos ajenos en la carpeta,
// la configuración cambiada) y no se borra nada: se avisa (Case, A1).
const MAXIMO_A_BORRAR = 5

const archivoConfig = process.env.NUBIO_BACKUP_ENV ?? join(homedir(), '.nubio', 'backup.env')
if (existsSync(archivoConfig)) dotenv.config({ path: archivoConfig, quiet: true })

const urlTexto = process.env.BACKUP_DATABASE_URL
// Ningún programa hijo la necesita entera (pg_dump recibe los datos separados):
// que no viaje en su entorno (Case, B3)
delete process.env.BACKUP_DATABASE_URL
if (!urlTexto) {
    console.error(`Falta BACKUP_DATABASE_URL. Ponela en ${archivoConfig} (ver docs/backups.md).`)
    process.exit(1)
}

// Cualquier error de configuración corta ANTES de conectarse o de borrar nada.
function fallar(mensaje) {
    console.error(mensaje)
    process.exit(1)
}

// La carpeta tiene que estar dentro de la del usuario: ahí Windows deja leer
// solo a esta cuenta (y a los administradores). Una carpeta en la raíz de C:
// hereda lectura para todos los usuarios de la máquina (revisión de Case del
// backup, M4). Mientras corre, el dump sin cifrar pasa por acá.
const carpeta = resolve(process.env.BACKUP_DIR ?? join(homedir(), 'Backups', 'nubio'))
const enWindows = process.platform === 'win32'
const comparable = (ruta) => (enWindows ? ruta.toLowerCase() : ruta)
if (!comparable(carpeta).startsWith(comparable(resolve(homedir()) + sep))) {
    fallar(`BACKUP_DIR tiene que estar dentro de ${homedir()} (está en ${carpeta}).`)
}

// Cuántos backups conservar. Tiene que ser un entero de 1 en adelante: con un
// valor inválido ("30 dias" da NaN) o 0, la rotación borraba TODOS los
// backups, incluido el recién hecho (revisión de Case del backup, M3).
const conservar = Number(process.env.BACKUP_CONSERVAR ?? 30)
if (!Number.isInteger(conservar) || conservar < 1) {
    fallar(`BACKUP_CONSERVAR tiene que ser un número entero de 1 en adelante (está en "${process.env.BACKUP_CONSERVAR}").`)
}
const mensuales = Number(process.env.BACKUP_MENSUALES ?? 12)
if (!Number.isInteger(mensuales) || mensuales < 0) {
    fallar(`BACKUP_MENSUALES tiene que ser un número entero de 0 en adelante (está en "${process.env.BACKUP_MENSUALES}").`)
}
const pgDump = process.env.PG_BIN ? join(process.env.PG_BIN, 'pg_dump') : 'pg_dump'
const pgRestore = process.env.PG_BIN ? join(process.env.PG_BIN, 'pg_restore') : 'pg_restore'
const ageBin = process.env.AGE_BIN ? join(process.env.AGE_BIN, 'age') : 'age'

// La clave pública de age (age1 + 58 letras y números en minúscula; el dígito
// de control lo revisa age al cifrar). Sin ella no se hace el backup: un backup
// sin cifrar es justo lo que se quiere evitar.
const destinatario = (process.env.BACKUP_AGE_DESTINATARIO ?? '').trim()
if (!/^age1[0-9a-z]{58}$/.test(destinatario)) {
    fallar(`Falta BACKUP_AGE_DESTINATARIO (la clave pública de age, empieza con "age1") en ${archivoConfig}. Ver docs/backups.md.`)
}
// La carpeta de afuera puede estar en cualquier lado (G:\ de Google Drive): lo
// que va ahí ya está cifrado.
const copiaDir = process.env.BACKUP_COPIA_DIR ? resolve(process.env.BACKUP_COPIA_DIR) : null

// age con un entorno mínimo: no necesita nada del nuestro (Case, B3)
const entornoAge = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }
const versionAge = spawnSync(ageBin, ['--version'], { encoding: 'utf8', env: entornoAge })
if (versionAge.error || versionAge.status !== 0) {
    fallar(versionAge.error?.code === 'ENOENT'
        ? 'No se encontró age. Instalalo con "winget install FiloSottile.age" y poné AGE_BIN en el archivo de configuración.'
        : 'age no responde: revisá la instalación.')
}

// Cifra `origen` en `destino` (pasando por un .parcial) y comprueba el
// resultado. Devuelve true si salió bien. No borra el origen: lo hace quien llama.
function cifrar(origen, destino) {
    const parcial = `${destino}.parcial`
    try {
        const r = spawnSync(ageBin, ['--encrypt', '--recipient', destinatario, '--output', parcial, origen], {
            env: entornoAge, stdio: ['ignore', 'inherit', 'inherit'],
        })
        if (r.error || r.status !== 0 || !estaCifrado(parcial, statSync(origen).size)) return false
        renameSync(parcial, destino)
        return true
    } catch (err) {
        console.error(`Error al cifrar (${err.code ?? err.message}).`)
        return false
    } finally {
        if (existsSync(parcial)) unlinkSync(parcial)
    }
}

// Si la URL está mal escrita, new URL tira un error que Node imprime con la URL
// entera, contraseña incluida, y la tarea programada lo guardaría en el log
// (revisión de Case del backup, B1). Por eso se atrapa y se da otro mensaje.
let url
try {
    url = new URL(urlTexto)
} catch {
    fallar(`BACKUP_DATABASE_URL no es una URL válida. Revisala en ${archivoConfig}.`)
}
const esNeon = url.hostname.endsWith('neon.tech')
// Sin TLS solo se acepta una base en esta misma máquina (para probar el script
// en local). Cualquier otro servidor va cifrado y verificado, sea Neon o no: si
// algún día se cambia de proveedor, el backup no puede pasar a viajar en claro
// (revisión de Case del backup, B2).
const esLocal = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
// De qué base son los backups: va en el nombre, para no mezclarlos (Case, M4)
const base = baseDeHost(url.hostname)

// Neon recomienda pg_dump por la conexión DIRECTA, no por el pooler (PgBouncer,
// host con "-pooler"): el pooler reparte las consultas entre conexiones y un
// dump largo necesita una sola sesión de principio a fin.
if (esNeon) url.hostname = url.hostname.replace('-pooler.', '.')

// Los datos de conexión van por variables de entorno de libpq y no en la línea
// de comandos: los argumentos de un proceso los puede ver cualquier programa
// de la máquina (el administrador de tareas), y ahí estaría la contraseña.
const entorno = {
    ...process.env,
    PGHOST: url.hostname,
    PGPORT: url.port || '5432',
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: url.pathname.slice(1),
}
// La misma regla que db.js: cifrado Y certificado verificado (verify-full
// revisa también que el host sea el que pedimos). Para verificar, libpq
// necesita los certificados raíz en un archivo. "system" no sirve en Windows
// (el OpenSSL de PostgreSQL no lee el almacén de Windows), así que se usan los
// que trae Node, los mismos con que la API verifica a Neon.
// El archivo va en ~/.nubio, la misma carpeta privada que la configuración, y
// no en la carpeta temporal: en Linux /tmp es compartida, y otra cuenta podría
// crear antes un archivo con ese nombre y meterle su propia CA (B3).
if (!esLocal) {
    const carpetaNubio = join(homedir(), '.nubio')
    mkdirSync(carpetaNubio, { recursive: true })
    const raices = join(carpetaNubio, 'certificados-raiz.pem')
    writeFileSync(raices, tls.rootCertificates.join('\n'), { mode: 0o600 })
    entorno.PGSSLMODE = 'verify-full'
    entorno.PGSSLROOTCERT = raices
    // Channel binding (lo que pide channel_binding=require en la URL de Neon):
    // ata el login (SCRAM) a ESTA conexión TLS. Con verify-full ya se sabe que
    // del otro lado está Neon; esto suma que la contraseña no sirve para otra
    // conexión aunque alguien se meta en el medio. Va aparte porque el script
    // no usa los parámetros de la URL: arma la conexión campo por campo.
    entorno.PGCHANNELBINDING = 'require'
}

mkdirSync(carpeta, { recursive: true })

// Una sola corrida a la vez (Case, M1): con eso, al arrancar se pueden borrar
// ya los restos de una corrida cortada (que tienen el dump SIN cifrar), sin
// esperar un día por miedo a pisar otra que esté en curso.
const candado = join(carpeta, 'backup.lock')
function tomarCandado() {
    try {
        const fd = openSync(candado, 'wx')
        writeSync(fd, String(process.pid))
        closeSync(fd)
        return true
    } catch (err) {
        if (err.code !== 'EEXIST') throw err
        const pid = Number(readFileSync(candado, 'utf8'))
        try {
            process.kill(pid, 0) // ¿sigue vivo ese proceso?
            return false
        } catch {
            unlinkSync(candado) // quedó de una corrida que se cortó
            return tomarCandado()
        }
    }
}
if (!tomarCandado()) fallar('Ya hay otro backup corriendo (backup.lock). Si no es así, borrá ese archivo.')

// Al salir, por donde sea (bien, con error o con una excepción): el dump sin
// cifrar de esta corrida no queda en el disco, y se suelta el candado.
let temporal = null
process.on('exit', () => {
    try { if (temporal && existsSync(temporal)) unlinkSync(temporal) } catch { /* se borra en la próxima corrida */ }
    try { unlinkSync(candado) } catch { /* ya no estaba */ }
})

// Restos de corridas cortadas a la mitad (se apagó la PC, se mató la tarea): un
// .dump.parcial es un dump sin cifrar. Se borran ya (Case, M1).
for (const f of readdirSync(carpeta).filter((f) => /^nubio-.*\.dump(\.age)?\.parcial$/.test(f))) {
    unlinkSync(join(carpeta, f))
    console.log(`Borrado resto de una corrida cortada: ${f}`)
}

// Hora local con segundos: dos backups seguidos no se pisan y el nombre ordena por fecha.
const ahora = new Date()
const nombre = nombreBackup(base, ahora)
const cifrado = join(carpeta, nombre)
// Se escribe con otro nombre y se borra al final: si pg_dump falla a mitad, no
// queda nada que parezca un backup bueno.
temporal = join(carpeta, `${nombre.replace(/\.age$/, '')}.parcial`)

console.log(`Haciendo backup de ${url.hostname}/${entorno.PGDATABASE}...`)
// --format=custom: comprimido, y pg_restore puede restaurar todo o una tabla sola.
const dump = spawnSync(pgDump, ['--format=custom', '--no-owner', '--no-privileges', `--file=${temporal}`], {
    env: entorno,
    stdio: ['ignore', 'inherit', 'inherit'],
})
if (dump.error || dump.status !== 0) {
    fallar(dump.error?.code === 'ENOENT'
        ? 'No se encontró pg_dump. Instalá PostgreSQL o poné PG_BIN en el archivo de configuración.'
        : `pg_dump terminó con error (código ${dump.status}).`)
}

// Comprobación: pg_restore --list lee el índice del archivo. Si está roto, falla.
const lista = spawnSync(pgRestore, ['--list', temporal], { encoding: 'utf8', env: entornoAge })
if (lista.status !== 0 || !lista.stdout.includes('TABLE DATA')) {
    fallar('El backup se generó pero no se puede leer: no se guarda.')
}
const tablas = lista.stdout.split('\n').filter((l) => l.includes('TABLE DATA')).length
const megas = (statSync(temporal).size / 1024 / 1024).toFixed(1)
if (!cifrar(temporal, cifrado)) {
    fallar('No se pudo cifrar el backup con age: no se guarda (no queda ninguna copia sin cifrar).')
}
unlinkSync(temporal)
temporal = null
console.log(`Listo: ${cifrado} (${megas} MB, ${tablas} tablas con datos, cifrado con age)`)

// Los .dump viejos, de antes del cifrado (eran de esta misma base): se cifran
// con el nombre nuevo y se borra la versión sin cifrar. Si el cifrado ya
// existía (una corrida anterior se cortó justo ahí), se comprueba antes de
// borrar el original (Case, B1). El borrado no pisa el disco: lo que protege
// los restos es el cifrado del dispositivo (ver docs/backups.md).
let errores = 0
for (const f of readdirSync(carpeta).filter((f) => VIEJO.test(f))) {
    const origen = join(carpeta, f)
    const destinoViejo = join(carpeta, nombreBackup(base, VIEJO.exec(f)[1]))
    const yaCifrado = existsSync(destinoViejo) && estaCifrado(destinoViejo, statSync(origen).size)
    if (yaCifrado || cifrar(origen, destinoViejo)) {
        unlinkSync(origen)
        console.log(`Cifrado y borrado el original: ${f}`)
    } else {
        errores++
        console.error(`No se pudo cifrar ${f}: queda sin cifrar. Revisalo.`)
    }
}

// La carpeta de afuera: si no está configurada o no se puede leer (Google
// Drive cerrado), se sigue solo con la local y se avisa.
let afuera = null
if (!copiaDir) {
    console.error('ATENCIÓN: falta BACKUP_COPIA_DIR: los backups quedan solo en esta PC (ver docs/backups.md).')
    errores++
} else {
    try {
        mkdirSync(copiaDir, { recursive: true })
        // Copias cortadas a la mitad, de hace más de un día (Case, B2)
        for (const f of readdirSync(copiaDir).filter((f) => /^nubio-.*\.parcial$/.test(f))) {
            if (Date.now() - statSync(join(copiaDir, f)).mtimeMs > 24 * 60 * 60 * 1000) unlinkSync(join(copiaDir, f))
        }
        afuera = new Set(readdirSync(copiaDir))
    } catch (err) {
        // El backup local quedó bien: se avisa (en el log de la tarea) y se sigue
        console.error(`No se pudo usar ${copiaDir} (${err.code ?? err.message}). ¿Está Google Drive abierto? No se pudo copiar afuera: se reintenta en la próxima corrida.`)
        errores++
    }
}

// Rotación (utils/archivosBackup.js): los últimos `conservar` y el primero de
// cada mes de los últimos `mensuales` meses, solo de esta base, y nunca el de
// esta corrida. Se calcula UNA vez, sobre los archivos de las dos carpetas
// juntos, y se aplica igual en las dos: si se calculara en cada una, con
// archivos distintos, un backup podría conservarse en la PC y borrarse afuera,
// y cada corrida lo volvería a copiar.
const locales = new Set(readdirSync(carpeta))
const { borrar: aRotar, futuros } = aBorrar([...new Set([...locales, ...(afuera ?? [])])], {
    base, diarios: conservar, mensuales, ahora, conservar: nombre,
})
if (futuros.length) {
    console.error(`ATENCIÓN: hay ${futuros.length} backup(s) con fecha futura (${futuros.slice(0, 3).join(', ')}…): no cuentan para la rotación y no se borran. ¿La hora de la PC está bien? ¿Alguien copió archivos a la carpeta?`)
    errores++
}
const borrar = new Set(aRotar)
if (borrar.size > MAXIMO_A_BORRAR) {
    console.error(`ATENCIÓN: la rotación quería borrar ${borrar.size} backups (lo normal es 0, 1 o 2): no se borró nada. Revisá las carpetas y la configuración.`)
    errores++
    borrar.clear()
}
for (const [dir, nombres, rotulo] of [[carpeta, locales, ''], [copiaDir, afuera, 'afuera: ']]) {
    if (!nombres) continue
    for (const f of [...nombres].filter((n) => borrar.has(n))) {
        try {
            unlinkSync(join(dir, f))
            console.log(`Borrado por antiguo: ${rotulo}${f}`)
        } catch (err) {
            console.error(`No se pudo borrar ${rotulo}${f} (${err.code ?? err.message}).`)
            errores++
        }
    }
}

// La copia de afuera: los cifrados de esta base que se conservan y todavía no
// están ahí (si una vez Google Drive no estaba, se ponen al día en la corrida
// siguiente). Solo lo que de verdad está cifrado, y se comprueba el tamaño de
// la copia (Case, B2).
if (afuera) {
    const paraCopiar = readdirSync(carpeta).filter((f) => f.startsWith(`nubio-${base}-`) && f.endsWith('.dump.age') && !afuera.has(f) && !borrar.has(f))
    for (const f of paraCopiar) {
        const origen = join(carpeta, f)
        const parcial = join(copiaDir, `${f}.parcial`)
        try {
            if (!estaCifrado(origen)) {
                console.error(`No se copia afuera ${f}: no parece un archivo cifrado con age. Revisalo.`)
                errores++
                continue
            }
            copyFileSync(origen, parcial)
            if (statSync(parcial).size !== statSync(origen).size) throw new Error('la copia quedó de otro tamaño')
            renameSync(parcial, join(copiaDir, f))
            console.log(`Copiado afuera: ${f}`)
        } catch (err) {
            if (existsSync(parcial)) unlinkSync(parcial)
            console.error(`No se pudo copiar ${f} a ${copiaDir} (${err.code ?? err.message}). Se reintenta en la próxima corrida.`)
            errores++
        }
    }
}
console.log(`Terminado ${sello(new Date())}${errores ? ` con ${errores} aviso(s): revisá los mensajes de arriba` : ''}.`)
if (errores) process.exitCode = 1
