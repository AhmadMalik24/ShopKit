export default function onboardingBody(req, res, next) {
  if (process.env.NODE_ENV !== 'production') {
    console.info('Stripe onboarding input', {
      path: req.originalUrl,
      contentType: req.get('content-type') || 'missing',
      hasAcceptTerms: Object.prototype.hasOwnProperty.call(req.body || {}, 'acceptTerms'),
      acceptTermsIsTrue: req.body?.acceptTerms === true,
      acceptTermsType: typeof req.body?.acceptTerms,
    });
  }
  if (!req.is('application/json')) {
    return res.status(415).json({ success: false, data: null, code: 'onboarding_json_required',
      error: 'Send Body as raw JSON with Content-Type: application/json.' });
  }
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    return res.status(400).json({ success: false, data: null, code: 'onboarding_body_required',
      error: 'Send the onboarding fields as a JSON object.' });
  }
  if (!Object.prototype.hasOwnProperty.call(req.body, 'acceptTerms')) {
    return res.status(400).json({ success: false, data: null, code: 'onboarding_terms_missing',
      error: 'acceptTerms is missing at the top level of the received JSON body. Send "acceptTerms": true after accepting the Stripe agreement.' });
  }
  next();
}
