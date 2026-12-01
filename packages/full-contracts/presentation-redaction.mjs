const text=(v,n=512)=>typeof v==="string"?v.slice(0,n).toWellFormed():"";
export function redactPresentationText(value,max=12000){
  // Best-effort display redaction, not a claim to recognize arbitrary secrets.
  return text(value,max).replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,"[private key redacted]")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+\/-]+/gi,"$1[redacted]")
    .replace(/\b((?:password|passwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|authorization)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,"$1[redacted]")
    .replace(/\b(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,})\b/g,"[credential redacted]")
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi,"$1[redacted]@")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g,"");
}

// Redact before truncating so credentials crossing the preview boundary stay hidden.
export function activityPreview(value,max=320){
  if(typeof value!=="string"||value.length>16000)return "";
  return redactPresentationText(value,value.length).replace(/\s+/g," ").trim().slice(0,max).toWellFormed();
}
