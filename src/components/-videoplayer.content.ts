import { t } from 'intlayer'
import type { Dictionary } from 'intlayer'

const videoplayerContent = {
  key: 'videoplayer',
  content: {
    gazeLayer: t({ en: 'Gaze', ja: '視線' }),
    pickGazeTargetHint: t({
      en: 'Click the point the participant is looking at',
      ja: '参加者が見ている点をクリックしてください',
    }),
  },
} satisfies Dictionary

export default videoplayerContent
