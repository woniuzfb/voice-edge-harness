/** `voiceEdge` namespace dictionaries. */

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = {
  'user.aria': '镜像的用户消息',
  'assistant.aria': '镜像的助手回复',
  'reasoning.label': '思考过程',
  'tool.aria': 'Harness 工具调用',
  'tool.running': '执行中',
  'tool.succeeded': '完成',
  'tool.failed': '失败',
  'copy': '复制',
  'copied': '已复制',
  'nav.prevUser': '上一条用户消息',
  'nav.nextUser': '下一条用户消息',
} satisfies Record<string, string>

/** The voiceEdge namespace key union. */
export type VoiceEdgeKey = keyof typeof zh

/** English dictionary, checked complete against the zh key set. */
export const en = {
  'user.aria': 'Mirrored user message',
  'assistant.aria': 'Mirrored assistant reply',
  'reasoning.label': 'Reasoning',
  'tool.aria': 'Harness tool call',
  'tool.running': 'Running',
  'tool.succeeded': 'Completed',
  'tool.failed': 'Failed',
  'copy': 'Copy',
  'copied': 'Copied',
  'nav.prevUser': 'Previous user message',
  'nav.nextUser': 'Next user message',
} satisfies Record<VoiceEdgeKey, string>

/** Japanese dictionary, checked complete against the zh key set. */
export const ja = {
  'user.aria': 'ミラーされたユーザーメッセージ',
  'assistant.aria': 'ミラーされたアシスタントの返信',
  'reasoning.label': '思考プロセス',
  'tool.aria': 'Harness ツール呼び出し',
  'tool.running': '実行中',
  'tool.succeeded': '完了',
  'tool.failed': '失敗',
  'copy': 'コピー',
  'copied': 'コピーしました',
  'nav.prevUser': '前のユーザーメッセージ',
  'nav.nextUser': '次のユーザーメッセージ',
} satisfies Record<VoiceEdgeKey, string>

/** Spanish dictionary, checked complete against the zh key set. */
export const es = {
  'user.aria': 'Mensaje de usuario reflejado',
  'assistant.aria': 'Respuesta del asistente reflejada',
  'reasoning.label': 'Razonamiento',
  'tool.aria': 'Llamada a herramienta de Harness',
  'tool.running': 'En ejecución',
  'tool.succeeded': 'Completado',
  'tool.failed': 'Error',
  'copy': 'Copiar',
  'copied': 'Copiado',
  'nav.prevUser': 'Mensaje de usuario anterior',
  'nav.nextUser': 'Siguiente mensaje de usuario',
} satisfies Record<VoiceEdgeKey, string>

/** French dictionary, checked complete against the zh key set. */
export const fr = {
  'user.aria': 'Message utilisateur en miroir',
  'assistant.aria': 'Réponse de l\'assistant en miroir',
  'reasoning.label': 'Raisonnement',
  'tool.aria': 'Appel d\'outil Harness',
  'tool.running': 'En cours',
  'tool.succeeded': 'Terminé',
  'tool.failed': 'Échec',
  'copy': 'Copier',
  'copied': 'Copié',
  'nav.prevUser': 'Message utilisateur précédent',
  'nav.nextUser': 'Message utilisateur suivant',
} satisfies Record<VoiceEdgeKey, string>

/** German dictionary, checked complete against the zh key set. */
export const de = {
  'user.aria': 'Gespiegelte Benutzernachricht',
  'assistant.aria': 'Gespiegelte Assistentenantwort',
  'reasoning.label': 'Denkvorgang',
  'tool.aria': 'Harness-Tool-Aufruf',
  'tool.running': 'Wird ausgeführt',
  'tool.succeeded': 'Abgeschlossen',
  'tool.failed': 'Fehlgeschlagen',
  'copy': 'Kopieren',
  'copied': 'Kopiert',
  'nav.prevUser': 'Vorherige Benutzernachricht',
  'nav.nextUser': 'Nächste Benutzernachricht',
} satisfies Record<VoiceEdgeKey, string>

/** Russian dictionary, checked complete against the zh key set. */
export const ru = {
  'user.aria': 'Зеркалированное сообщение пользователя',
  'assistant.aria': 'Зеркалированный ответ ассистента',
  'reasoning.label': 'Рассуждение',
  'tool.aria': 'Вызов инструмента Harness',
  'tool.running': 'Выполняется',
  'tool.succeeded': 'Завершено',
  'tool.failed': 'Ошибка',
  'copy': 'Копировать',
  'copied': 'Скопировано',
  'nav.prevUser': 'Предыдущее сообщение пользователя',
  'nav.nextUser': 'Следующее сообщение пользователя',
} satisfies Record<VoiceEdgeKey, string>

/** Portuguese dictionary, checked complete against the zh key set. */
export const pt = {
  'user.aria': 'Mensagem de usuário espelhada',
  'assistant.aria': 'Resposta do assistente espelhada',
  'reasoning.label': 'Raciocínio',
  'tool.aria': 'Chamada de ferramenta Harness',
  'tool.running': 'Em execução',
  'tool.succeeded': 'Concluído',
  'tool.failed': 'Falhou',
  'copy': 'Copiar',
  'copied': 'Copiado',
  'nav.prevUser': 'Mensagem de usuário anterior',
  'nav.nextUser': 'Próxima mensagem de usuário',
} satisfies Record<VoiceEdgeKey, string>
