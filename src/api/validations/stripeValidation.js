import Joi from 'joi';
const amount = Joi.alternatives().try(Joi.string().pattern(/^\d+(\.\d{1,2})?$/), Joi.number().positive().precision(2).strict()).required();
const file = Joi.string().pattern(/^file_[a-zA-Z0-9_]+$/);
const address = Joi.object({ country: Joi.string().valid('US').default('US'), line1: Joi.string().max(200).required(), line2: Joi.string().max(200).allow(''), city: Joi.string().max(100).required(), state: Joi.string().length(2).uppercase().required(), postal_code: Joi.string().pattern(/^\d{5}(-\d{4})?$/).required() });
const verification = Joi.object({ document: Joi.object({ front: file.required(), back: file }), additional_document: Joi.object({ front: file.required(), back: file }) });
const individual = Joi.object({ first_name: Joi.string().max(100), last_name: Joi.string().max(100), email: Joi.string().email(), phone: Joi.string().max(30), address, dob: Joi.object({ day: Joi.number().integer().min(1).max(31).required(), month: Joi.number().integer().min(1).max(12).required(), year: Joi.number().integer().min(1900).max(new Date().getFullYear() - 18).required() }), ssn_last_4: Joi.string().pattern(/^\d{4}$/), id_number: Joi.string().max(50), verification });
export const rechargeSchema = Joi.object({ amount, paymentMethodId: Joi.string().pattern(/^pm_[a-zA-Z0-9_]+$/).required() });
export const bankSchema = Joi.object({ bankTokenId: Joi.string().pattern(/^btok_[a-zA-Z0-9_]+$/).required() });
export const withdrawalSchema = Joi.object({ amount, bankAccountId: Joi.string().uuid().required() });
export const personSchema = Joi.object({ personToken: Joi.string().pattern(/^cpt_[a-zA-Z0-9_]+$/).required(), personId: Joi.string().pattern(/^person_[a-zA-Z0-9_]+$/) });
export const onboardingSchema = Joi.object({
  businessType: Joi.string().valid('individual', 'company').default('individual'),
  accountToken: Joi.string().pattern(/^ct_[a-zA-Z0-9_]+$/),
  businessProfile: Joi.object({ name: Joi.string().max(200), url: Joi.string().uri({ scheme: ['https'] }), mcc: Joi.string().pattern(/^\d{4}$/), product_description: Joi.string().max(1000) }),
  individual, company: Joi.object({ name: Joi.string().max(200), tax_id: Joi.string().max(30), phone: Joi.string().max(30), address, owners_provided: Joi.boolean(), directors_provided: Joi.boolean(), executives_provided: Joi.boolean(), structure: Joi.string().max(100) }),
  acceptTerms: Joi.boolean().strict().required().messages({ 'boolean.base': 'acceptTerms must be a JSON boolean (true or false), not a string', 'any.required': 'acceptTerms is required at the top level of the JSON body' }),
}).without('accountToken', ['individual', 'company']).custom((value, helpers) => {
  if (!value.accountToken && value.businessType === 'company' && value.individual) return helpers.message('Use company details for company accounts');
  if (!value.accountToken && value.businessType === 'individual' && value.company) return helpers.message('Use individual details for individual accounts');
  return value;
});
