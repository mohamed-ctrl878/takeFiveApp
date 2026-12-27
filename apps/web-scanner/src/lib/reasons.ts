import { useLive, useLoad, type ReasonChoices } from '@tf/web-common';
import { api } from './session';

/** The administration's reasons for one place; follows its edits at once (live topic `config`). */
export function useReasons(context: 'food_extra' | 'reward_extra' | 'grant' | 'identify' | 'deduct'): ReasonChoices | undefined {
  const r = useLoad(() => api.get<ReasonChoices>(`/v1/scanner/reasons/${context}`), [context]);
  useLive(api.live, ['config'], r.reload);
  return r.data;
}
