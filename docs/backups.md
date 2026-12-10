# Backups de la base de producción

`npm run backup` (`scripts/backup.js`) hace un `pg_dump` de Neon, comprueba que se pueda leer (`pg_restore --list`), lo **cifra con `age`** y borra la versión sin cifrar. Después copia el cifrado a una carpeta de **Google Drive**, fuera de la PC. Conserva, en las dos carpetas, los últimos 30 y el primero de cada mes durante 12 meses (desde el 28/11/2026; antes eran `.dump` sin cifrar, solo en la PC).

**Por qué:** hasta el 10/12/2026, el plan gratis de Neon solo permitía volver atrás 6 horas: si se borraba algo y nadie lo notaba en el día, no se podía recuperar. Desde entonces (plan Launch) Neon permite volver atrás 7 días, al minuto. Los backups siguen: cubren lo que pase de 7 días, un problema con la cuenta o el proyecto de Neon, y son una copia que no depende de un solo proveedor.

## 1. Usuario de solo lectura en Neon (una sola vez)

El backup NO usa la misma URL que la API: esa es la del dueño de la base, que puede borrar tablas. Con un usuario de solo lectura, si alguien lee `backup.env` en esta computadora puede copiar los datos, pero no romper producción (revisión de Case del backup, M2).

1. Generar una contraseña (Neon pide contraseñas largas para los usuarios creados por SQL):
   ```powershell
   node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
   ```
2. En el SQL Editor de Neon, conectado con el usuario dueño (el de la API, el que crea las tablas), reemplazando `<contraseña>` y `<base>` (el nombre de la base: lo que va después de la última `/` en la URL, sin el `?...`):
   ```sql
   CREATE ROLE nubio_backup LOGIN PASSWORD '<contraseña>';
   GRANT CONNECT ON DATABASE <base> TO nubio_backup;
   GRANT USAGE ON SCHEMA public TO nubio_backup;
   GRANT SELECT ON ALL TABLES IN SCHEMA public TO nubio_backup;
   GRANT SELECT ON ALL SEQUENCES IN SCHEMA public TO nubio_backup;
   -- Para las tablas que se creen más adelante con los sql/00X_*.sql:
   ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO nubio_backup;
   ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON SEQUENCES TO nubio_backup;
   ```
   El `ALTER DEFAULT PRIVILEGES` vale solo para las tablas que cree ESE mismo usuario: los `sql/` se tienen que seguir corriendo con él.
3. Armar la URL del backup: la misma de la API, cambiando usuario y contraseña: `postgresql://nubio_backup:<contraseña>@<host>/<base>?sslmode=require`.
4. Comprobar que no puede escribir (pide la contraseña; `<host>` es el de la URL, sin `-pooler`):
   ```powershell
   $env:PGSSLMODE = "require"
   psql -h <host> -U nubio_backup -d <base> -c "DELETE FROM alertas WHERE false"
   Remove-Item Env:PGSSLMODE
   ```
   Tiene que dar `permission denied for table alertas`.

## 2. Antes de empezar: cifrado del disco y cuenta de Google (una sola vez)

- **Cifrado del dispositivo** (Configuración → Privacidad y seguridad → Cifrado del dispositivo): tiene que estar activo. Mientras corre el backup, el dump sin cifrar pasa unos minutos por el disco, y los archivos borrados se pueden recuperar con herramientas si alguien se lleva la PC. Con el disco cifrado, no. Windows 11 Home lo trae solo si el equipo lo soporta: si no aparece la opción, avisá.
- **Verificación en dos pasos en la cuenta de Google** donde van los backups: quien entre a esa cuenta no puede leerlos (están cifrados), pero sí borrarlos.

## 3. Las claves de age (una sola vez)

Los backups se cifran con [age](https://age-encryption.org), con un par de claves:
- **La pública** (`age1...`) queda en la PC, en `backup.env`. Sirve para cifrar, no para descifrar: la tarea programada cifra sola sin tener ningún secreto.
- **La privada** (`AGE-SECRET-KEY-1...`) NO queda en la PC. Sin ella, nadie puede abrir los backups, ni siquiera quien entre a esta computadora o a la cuenta de Google. Tampoco vos: **si se pierde, los backups no se pueden restaurar.**

1. Instalar age (si todavía no está):
   ```powershell
   winget install FiloSottile.age
   ```
   Cerrá y volvé a abrir PowerShell, y probá `age --version`. Anotá en qué carpeta quedó, para `AGE_BIN` (paso 4):
   ```powershell
   Split-Path (Get-Command age).Source
   ```
2. Generar las claves en un archivo temporal, **una sola vez** (si lo corrés de nuevo, es otro par):
   ```powershell
   age-keygen -o "$env:USERPROFILE\clave-backup-nubio.txt"
   ```
   Imprime `Public key: age1...`: esa es la pública, para `backup.env` (paso 4).
3. Abrí el archivo (`notepad "$env:USERPROFILE\clave-backup-nubio.txt"`) y guardá la línea `AGE-SECRET-KEY-1...` en **dos lugares fuera de la PC**:
   - tu gestor de contraseñas, como nota segura ("Clave privada de los backups de Nubio");
   - impresa en papel, en un lugar seguro: si se pierde el gestor, es lo único que queda.
4. **Comprobá que lo guardado es la pareja de la pública** (Case, A2): si la privada guardada no corresponde a la pública de `backup.env`, todos los backups salen "bien" y no se pueden abrir nunca. Pegá en el archivo lo que guardaste en el gestor (reemplazando lo que había), guardá, y corré:
   ```powershell
   age-keygen -y "$env:USERPROFILE\clave-backup-nubio.txt"
   ```
   Tiene que imprimir exactamente la misma `age1...` del paso 2. Si no, algo se copió mal: volvé a copiarla.
5. Borrá el archivo de la PC, sin pasar por la papelera, y vaciá el historial del portapapeles (la clave pasó por ahí): `Win + V` → "Borrar todo".
   ```powershell
   Remove-Item "$env:USERPROFILE\clave-backup-nubio.txt"
   ```
   Si el Bloc de notas te pregunta al cerrarlo, guardá antes de borrar: si se cierra sin guardar, puede conservar el texto para la próxima vez que lo abras.

## 4. Configuración (una sola vez)

La URL lleva la contraseña: va en un archivo **fuera del repo**, nunca en el `.env` del proyecto.

En PowerShell:

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.nubio"
notepad "$env:USERPROFILE\.nubio\backup.env"
```

Contenido:

```
BACKUP_DATABASE_URL=postgresql://nubio_backup:...   # la del paso 1, NO la de Render
BACKUP_DIR=C:\Users\cezan\Backups\nubio
BACKUP_AGE_DESTINATARIO=age1...                     # la clave PÚBLICA del paso 3
BACKUP_COPIA_DIR=G:\Mi unidad\nubio-backups          # una carpeta de Google Drive (la de tu PC)
PG_BIN=C:\Program Files\PostgreSQL\18\bin
AGE_BIN=C:\...\age                                  # la carpeta que anotaste en el paso 3
```

- `BACKUP_COPIA_DIR` es la carpeta que **Google Drive para escritorio** sincroniza (por defecto, la unidad `G:\Mi unidad`). El script copia ahí cada backup cifrado, y Google Drive lo sube solo. Si un día Google Drive no está abierto, el backup local se hace igual, el log lo avisa y la próxima corrida copia los que falten. Que sea una carpeta **solo para esto** y no compartida con nadie.
- `PG_BIN` y `AGE_BIN` con la ruta completa (Case, B4): sin ellas, Windows busca el programa también en la carpeta actual.
- Sin `BACKUP_AGE_DESTINATARIO` el script no hace el backup: un backup sin cifrar es justo lo que se quiere evitar.
- La URL puede ser la del pooler (`-pooler` en el host): el script la cambia sola a la conexión directa, que es la que Neon recomienda para `pg_dump`.
- La conexión va cifrada y con el certificado verificado (`verify-full`), igual que la API. Sin TLS solo acepta una base en esta misma máquina (`localhost`), para probar.
- `BACKUP_DIR` tiene que estar dentro de tu carpeta de usuario (`C:\Users\...`): ahí solo tu cuenta de Windows puede leer. El script se niega a guardar en otro lado.
- Si algo de la configuración está mal (`BACKUP_CONSERVAR` que no es un entero, URL mal escrita), corta sin conectarse ni borrar nada, y el mensaje no muestra la contraseña.
- Opcionales: `BACKUP_CONSERVAR=30` (cuántos diarios guardar, entero de 1 en adelante) y `BACKUP_MENSUALES=12` (cuántos meses guardar el primero del mes).

Probarlo a mano:

```powershell
cd C:\dev\nubio-api-produccion
npm run backup
```

Tiene que decir `Listo: ...nubio-<base>-aaaa-mm-dd_hhmmss.dump.age (x MB, n tablas con datos, cifrado con age)`, `Copiado afuera: ...` y `Terminado ...` sin avisos. La primera vez, además, cifra los `.dump` viejos de la carpeta y borra las versiones sin cifrar (`Cifrado y borrado el original: ...`).

**Cómo se llaman:** `nubio-<base>-aaaa-mm-dd_hhmmss.dump.age`, donde `<base>` es el proyecto de Neon (`ep-...`), o `local` si es la base de esta PC. Así los backups de una prueba nunca se mezclan con los de producción.

**Qué se conserva:** los últimos 30 y el primero de cada mes durante 12 meses, en la PC y en Google Drive (la misma cuenta, aplicada a las dos carpetas juntas). Nunca se borra el de la corrida actual. Si la rotación quiere borrar más de 5 de una vez (con uno por día, lo normal es 0, 1 o 2), no borra nada y avisa: algo raro pasa en las carpetas. Los backups con fecha futura no cuentan ni se borran, y el script avisa (¿la hora de la PC está bien? ¿alguien copió archivos?).

## 5. Programarlo (Programador de tareas de Windows)

PowerShell, una sola vez:

```powershell
$accion = New-ScheduledTaskAction -Execute "cmd.exe" -Argument '/c "cd /d C:\dev\nubio-api-produccion && npm run backup >> %USERPROFILE%\.nubio\backup.log 2>&1"'
$cuando = New-ScheduledTaskTrigger -Daily -At 13:00
$opciones = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName "Nubio backup" -Action $accion -Trigger $cuando -Settings $opciones
```

- Corre todos los días a las 13:00. `-StartWhenAvailable` hace que, si a esa hora la computadora estaba apagada, corra apenas se prenda.
- `-AllowStartIfOnBatteries -DontStopIfGoingOnBatteries`: que corra también con la notebook a batería. Por defecto Windows NO inicia la tarea si el equipo no está enchufado, y la deja "En cola" sin avisar: el 28/11/2026 no hubo backup a las 13:00 por eso.
- Para corregir una tarea ya creada: `$s = (Get-ScheduledTask -TaskName "Nubio backup").Settings; $s.DisallowStartIfOnBatteries = $false; $s.StopIfGoingOnBatteries = $false; Set-ScheduledTask -TaskName "Nubio backup" -Settings $s`.
- Correrlo ya, para probar: `Start-ScheduledTask -TaskName "Nubio backup"`, y después mirar `$env:USERPROFILE\.nubio\backup.log`.
- Borrar la tarea: `Unregister-ScheduledTask -TaskName "Nubio backup"`.
- Corre el script que haya en `C:\dev\nubio-api-produccion` en ese momento: la copia del repo que está siempre en `main` (ver `importar-boletines.md`). No desde `C:\dev\nubio-api`, que puede estar en otra rama con cambios a medias.
- **Nadie avisa si falla:** el Programador de tareas no manda nada. Mirá `backup.log` cada tanto (busca "ATENCIÓN" o "No se pudo"), o revisá que en Google Drive haya un backup de ayer. Un aviso automático cuando falta el backup del día está en las tareas pendientes.

## 6. Restaurar

**Nunca restaurar encima de producción a ciegas.** Primero en una base local, para mirar qué hay.

### La prueba de cada mes: `npm run restaurar-backup`

En **PowerShell o Windows Terminal** (en otras terminales, como Git Bash, la clave se vería en pantalla y el script no corre):

```powershell
cd C:\dev\nubio-api-produccion
npm run restaurar-backup
```

Restaura el backup de producción más nuevo en una base aparte de esta PC (`nubio_restore`, en 127.0.0.1: producción no se toca nunca):
1. Muestra qué backup eligió y de hace cuántas horas es. Nunca elige uno de la base local ni uno con fecha futura.
2. Pide la clave privada: pegala o tipeala ahí. No se ve en pantalla y **no se escribe en ningún archivo**: se le pasa a `age` directamente. Comprueba que sea la pareja de la pública de `backup.env`; si no, lo dice y no sigue.
3. Pide la contraseña de tu Postgres local (usuario `postgres`).
4. Descifra y restaura **todo por tuberías**: ni el backup descifrado ni el SQL tocan el disco. Lo carga en una sola transacción (o entra todo o nada) con un rol sin superusuario, `nubio_restaurador`, dueño solo de esa base. Muestra cuántas cuentas, usuarios, marcas, alertas y marcas de boletín tiene.
5. Borra la base de prueba. Termina con `la prueba salió bien`. Si algo falla, dice `La restauración FALLÓ` y por qué: nunca dice que salió bien si no salió.

- Si pegaste la clave desde el portapapeles, vacialo: `Win + V` → "Borrar todo".
- Otro backup (por ejemplo, uno bajado de Google Drive): `npm run restaurar-backup -- --archivo="C:\ruta\nubio-....dump.age"` (con `=`).
- Para mirar la base restaurada antes de borrarla: `-- --conservar`. Al terminar, borrala (el script dice cómo): es otra copia de los datos de los clientes.
- Si ya existe una base `nubio_restore` en la PC, la reemplaza. Si cortás a mitad (Ctrl+C, cerrar la ventana), puede quedar la base: la próxima corrida la reemplaza.
- **Una vez, hacela con la clave copiada del papel**, no del gestor: así sabés que el papel sirve.

**Por qué no alcanza con `pg_restore`** (descubierto en la primera prueba, el 28/11/2026): Neon guarda en cada columna una opción propia, `pg_attver`, y `pg_dump` la copia al backup. Un PostgreSQL normal no la reconoce, y cada `CREATE TABLE` que la trae falla entero: un `pg_restore` directo deja la base casi vacía. El script saca esas líneas (`crearFiltroNeon` en `utils/archivosBackup.js`; nunca dentro de los datos de una tabla). **Los datos del backup están completos**: es solo esa línea de configuración.

**Por qué con un rol sin superusuario** (revisión de Case): `age` cifra, pero no garantiza quién cifró. La clave pública no es secreta: con ella cualquiera puede armar un `.dump.age` que se descifra bien con tu privada. Restaurado como superusuario, un backup así podría ejecutar programas en tu PC (`COPY ... PROGRAM`, funciones en C). Como dueño de una sola base, no puede. Igual: **no restaures un archivo que no salió de tu `npm run backup`**.

### A mano (si no se puede usar el script)

Prefiero el script: a mano, la clave y el backup descifrado pasan por el disco y se restaura como superusuario. Si hace falta, en PowerShell, con `$PG = "C:\Program Files\PostgreSQL\18\bin"` y todo dentro de `$env:USERPROFILE\.nubio`:

```powershell
$T = "$env:USERPROFILE\.nubio\restaurar"; New-Item -ItemType Directory -Force $T | Out-Null
notepad "$T\clave.txt"                                     # pegá la clave y GUARDÁ antes de cerrar
age-keygen -y "$T\clave.txt"                                # tiene que dar la age1... de backup.env
age --decrypt -i "$T\clave.txt" -o "$T\backup.dump" "$env:USERPROFILE\Backups\nubio\nubio-<base>-aaaa-mm-dd_hhmmss.dump.age"
Remove-Item "$T\clave.txt"
& "$PG\pg_restore.exe" --no-owner --no-privileges -f "$T\backup.sql" "$T\backup.dump"
$lineas = [IO.File]::ReadAllLines("$T\backup.sql") | Where-Object { $_ -notmatch '^ALTER TABLE ONLY .+ SET \(pg_attver=\d+\);$' }
[IO.File]::WriteAllLines("$T\limpio.sql", $lineas, (New-Object Text.UTF8Encoding $false))
& "$PG\psql.exe" -h localhost -U postgres -c "CREATE DATABASE nubio_restore"
& "$PG\psql.exe" -X -1 -v ON_ERROR_STOP=1 -q -h localhost -U postgres -d nubio_restore -f "$T\limpio.sql"
```

El filtro saca solo las líneas enteras de `pg_attver` (con `^` y `$`). El archivo limpio se escribe en UTF-8 sin la marca que PowerShell agrega al principio, para que `psql` lo lea bien. Al terminar, borrá todo (son otra copia de los datos de los clientes) y vaciá el portapapeles:

```powershell
Remove-Item -Recurse "$env:USERPROFILE\.nubio\restaurar"
& "$PG\psql.exe" -h localhost -U postgres -c "DROP DATABASE nubio_restore"
```

### Restaurar producción

Volcar producción entera desde un backup es el último recurso, y se hace en **Neon, con una rama nueva**: restaurar ahí (en Neon las líneas de `pg_attver` se aceptan, no hace falta sacarlas), comprobar, y recién después apuntar `DATABASE_URL` a la rama. Una sola tabla: `--table=alertas` (por ejemplo) en `pg_restore`.

**Una copia fuera de línea cada mes** (recomendado, Case, M3): Google Drive sincroniza también los borrados, así que un error o un programa malicioso que borre la carpeta los borra también en la nube (quedan 30 días en la papelera de Drive). Copiá el backup más nuevo a un pendrive que guardes en otro lado: está cifrado, no pasa nada si se pierde.

**Probado:** el 28/11/2026, el backup de producción de ese día (descifrado con la clave guardada y restaurado en la PC sacando las líneas de `pg_attver`): 2 cuentas, 1.060 marcas, 2.172 alertas, 14.301 marcas de boletín. Antes solo se había probado con un backup de la base local, que no tiene esas líneas: por eso no se había visto el problema.

## Cuidados

- **La clave privada es lo único que abre los backups.** Nunca en la PC, en el repo ni en Google Drive. Si se pierde, se pierden todos los backups; si alguien la consigue, puede leer todos los que tenga a mano.
- **Si sospechás que se filtró:** generá un par nuevo (paso 3) y cambiá la pública en `backup.env`. Los backups viejos siguen abriéndose con la clave vieja: o se borran (de la PC, de Google Drive y de su papelera, y del pendrive), o se descifran con la vieja y se vuelven a cifrar con la nueva, uno por uno, para no perder el historial.
- **Un solo punto de pérdida:** todo depende de una clave. Si algún día otra persona de confianza tiene que poder restaurar sin vos, age acepta cifrar para dos claves públicas a la vez (la otra privada la guarda esa persona). El costo: una persona más puede leer todos los backups. Hoy no se usa.
- Un `.dump` **descifrado** (al restaurar) tiene los datos de los clientes y los hashes de las contraseñas sin protección: no lo subas a ningún lado y borralo al terminar.
- Mientras corre el backup, la versión sin cifrar está en `BACKUP_DIR` (`.dump.parcial`, dentro de tu carpeta de usuario) unos minutos: lo que tarda `pg_dump` y cifrarlo. Si la corrida se corta a la mitad (se apaga la PC), queda ahí hasta la corrida siguiente, que lo borra al arrancar. Un archivo borrado se puede recuperar con herramientas si alguien se lleva la PC: por eso el cifrado del dispositivo (paso 2).
- **Qué ve Google:** los nombres (con la fecha y la hora de cada backup) y los tamaños (cómo crece la base). No el contenido.
- **Una cuenta borrada sigue en los backups** hasta 12 meses (más 30 días en la papelera de Drive). Va en la política de privacidad.
- Un backup restaurado en una base local deja rastros en el disco de esa base: borrala al terminar y que el disco esté cifrado.
