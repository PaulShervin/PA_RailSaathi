// P3: the browser's Web Speech API, adapted to the provider contract. The recognizer itself (utterance lifecycle,
// duplicate and empty-transcript handling, restart limit) is the existing `UtteranceRecognizer`, unchanged. The browser
// speaker is the existing `Speaker`, which already satisfies `SpeechOutput`.
import { getRecognitionCtor, UtteranceRecognizer } from '../../recognizer'
import type { Recognizer, RecognizerProvider } from '../types'

export const browserRecognizerProvider: RecognizerProvider = {
  id: 'browser',
  supported: () => getRecognitionCtor() !== null,
  create(lang, h): Recognizer {
    const Ctor = getRecognitionCtor()
    if (!Ctor) throw new Error('SpeechRecognition is not available in this browser')
    const rec = new UtteranceRecognizer(Ctor, lang, { onInterim: h.onInterim, onFinal: h.onFinal, onFatal: h.onFatal })
    return { start: () => rec.start(), stop: () => rec.stop(), setLang: (l) => rec.setLang(l), dispose: () => rec.stop() }
  },
}
