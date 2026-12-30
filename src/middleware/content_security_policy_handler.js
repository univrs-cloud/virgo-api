import * as contentSecurityPolicyUtils from '../utils/content_security_policy.js';

function contentSecurityPolicyHandler(request, response, next) {
	response.set('Content-Security-Policy', contentSecurityPolicyUtils.POLICY);
	response.set('X-Frame-Options', 'DENY');
	next();
}

export default contentSecurityPolicyHandler;
