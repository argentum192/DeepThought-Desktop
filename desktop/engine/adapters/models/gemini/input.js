export function validateInput(image, settings) {
  if (!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(image))
    throw new Error('答案图片格式不正确');
  if (!settings.rubric?.trim() || !settings.question?.trim())
    throw new Error('请填写题号和评分细则');
}
