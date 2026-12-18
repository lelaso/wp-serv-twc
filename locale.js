window.T = {
  title: 'The Walking Chaveas',
  dateLocale: 'es-ES',

  assets: {
    small: { image: 'xd.avif', sound: 'xd.mp3' },
    big: { image: 'xdddd.avif', sound: 'xdddd.mp3' },
  },

  platforms: { youtube: 'YouTube', tiktok: 'TikTok', instagram: 'Instagram', twitter: 'X' },

  login: {
    title: 'The Walking Chaveas',
    nick: 'Nombre',
    password: 'Contraseña',
    user: 'Usuario',
    submit: 'Vamo',
    busy: ' · conectado',
    errors: {
      needPassword: 'Escribe la contraseña.',
      wrongPassword: 'Contraseña incorrecta.',
      tooMany: 'Demasiados intentos, espera 10 minutos.',
      noServer: 'No se puede contactar con el servidor.',
      pickUser: 'Elige tu usuario de Discord.',
      gone: 'Ese usuario ya no está disponible.',
      taken: 'Ese usuario ya está conectado.',
      otherTab: 'Has entrado desde otra pestaña.',
    },
  },

  nav: {
    prev: 'Anterior',
    next: 'Siguiente',
    empty: 'Sin enlaces',
    counter: (current, sinceCheckpoint, total) => `${current} / ${sinceCheckpoint} / ${total}`,
  },

  laugh: {
    small: { button: 'xd', verb: 'reído xd' },
    big: { button: 'XDDDD', verb: 'partido el culo XDDDD' },
    times: n => `×${n}`,
    sep: ', ',
    and: ' y ',
    // cuando hay aviso de XDDDD encima, el de xd continúa la frase
    continued: '... y ',
    did: (plural, verb) => ` se ${plural ? 'han' : 'ha'} ${verb}`,
  },

  queue: {
    dateLabel: 'Ir a una fecha',
    back: 'Volver al checkpoint',
    loading: 'Cargando historial…',
    links: n => `${n} enlaces`,
    checkpointBadge: '⚑ CHECKPOINT',
    description: 'Descripción',
    // un solo botón: comentarios dentro de la web (YouTube) o la publicación original en el resto
    comments: 'Comentarios',
    original: 'Ver original',
    moreComments: 'Más comentarios',
    commentMeta: c => `${c.author} · ${c.likes} me gusta${c.replies ? ` · ${c.replies} respuestas` : ''}`,
    setCheckpoint: '⚑ Checkpoint',
    setCheckpointTitle: 'Marcar este enlace como checkpoint',
    remove: 'Enlace roto',
    removeTitle: 'Eliminar este enlace roto',
    confirmRemove: '¿Eliminar este enlace? Si el mensaje no tiene otros enlaces válidos, se borrará de Discord.',
    removedFromDiscord: 'Mensaje borrado de Discord.',
    removedFromQueue: 'Quitado de la cola (el mensaje sigue en Discord).',
    noDate: 'No hay enlaces en esa fecha ni después.',
    nextDay: date => `No hay enlaces ese día; voy al siguiente (${date}).`,
  },

  people: {
    title: 'Conectados',
    admin: 'ADMIN',
    give: 'Ceder',
    giveTitle: name => `Hacer administrador a ${name}`,
    giveConfirm: name => `¿Ceder el control a ${name}?`,
    claim: 'Tomar el control',
    renameTitle: 'Pulsa para cambiar tu mote',
    renamePrompt: 'Nuevo mote (vacío para usar tu nombre del servidor)',
    score: name => `Risas de ${name}`,
    reconnecting: 'Reconectando…',
  },

  player: {
    unmute: 'Activar sonido',
    openWithAccount: 'Abrir con mi cuenta',
    cannotLoad: 'No se ha podido cargar.',
    youtubeBlocked: 'YouTube no permite ver este vídeo aquí (puto mossad).',
    tweetSensitive: 'X marca este contenido como sensible (a saber).',
    tweetNoEmbed: 'Este tweet no se puede insertar. Abre el original.',
    tweetNoLoad: 'No se ha podido cargar X (¿bloqueador de anuncios?). Abre el original.',
    tweetImage: 'Imagen del tuit',
  },
};