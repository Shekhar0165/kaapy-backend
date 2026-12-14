import { ConfigService } from '@nestjs/config';
import { CustomerAppService } from '../src/customer-app/customer-app.service.js';

describe('customer phone test mode, switched off', () => {
  function service(testOtp: string | undefined) {
    const config = { get: () => testOtp } as unknown as ConfigService;
    const unused = {} as never;
    return new CustomerAppService(unused, unused, unused, unused, unused, unused, unused, unused, unused, config);
  }

  it.each([undefined, '', 'abc', '12345'])('test code %j: 503 phone_verification_unavailable', async (testOtp) => {
    await expect(service(testOtp).startTestPhoneCode('acc', { phone: '+919876543210' })).rejects.toMatchObject({
      response: { code: 'phone_verification_unavailable' },
    });
    await expect(
      service(testOtp).confirmTestPhoneCode('acc', { code: '123456', phone: '+919876543210' }),
    ).rejects.toMatchObject({ response: { code: 'phone_verification_unavailable' } });
  });
});
