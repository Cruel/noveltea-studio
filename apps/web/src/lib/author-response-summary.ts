import type { ResumeTurnInput, ThreadInspection } from '@noveltea/engine'

export function summarizeAuthorResponse(prompt: ThreadInspection['pendingAuthorPrompt'], response: NonNullable<ResumeTurnInput['response']>): string {
  if (response.kind === 'continue') return response.budget ? 'Resume Turn with increased budget: ' + Object.entries(response.budget).map(([key, value]) => key + ': ' + value).join(', ') : 'Resume Turn'
  if (response.kind === 'question_set') {
    const questions = prompt?.kind === 'question_set' ? prompt.questions : []
    const answers = (response.answers ?? []).map(answer => {
      const question = questions.find(q => q.id === answer.questionId)
      const value = answer.kind === 'delegate' ? 'Delegated to Studio' : answer.kind === 'free_text' ? answer.text :
        question?.options.find(o => o.id === answer.optionId)?.label ?? answer.optionId
      return (question?.prompt ?? answer.questionId) + ': ' + value
    })
    const answered = new Set((response.answers ?? []).map(answer => answer.questionId))
    for (const question of questions) {
      if (!answered.has(question.id)) answers.push(question.prompt + ': ' + (response.delegateRemaining ? 'Delegated to Studio' : 'Skipped'))
    }
    if (response.delegateRemaining) answers.push('Delegate remaining questions')
    if (response.delegateFoundationApproval) answers.push('Delegate Foundation approval')
    return 'Question set response: ' + answers.join('; ')
  }
  const title = response.kind.replaceAll('_', ' ')
  const details = 'feedback' in response ? response.feedback : 'note' in response ? response.note : undefined
  const accepted = response.kind === 'foundation_approval' && response.decision === 'approve' ? response.acceptedDecisionIds ?? [] : []
  return title + ': ' + response.decision + (accepted.length ? ' · Protect: ' + accepted.join(', ') : '') + (details ? ' · ' + details : '')
}
