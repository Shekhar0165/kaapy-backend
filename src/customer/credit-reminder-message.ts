import type { LanguageCode } from '../common/languages.js';

/**
 * The push a shop sends to ask a customer to turn on Kaapy credit, in the
 * customer's app language. Placeholder: {shop}.
 *
 * Status: ai-draft. A native speaker must review these before release
 * (see kaapyapp/LANGUAGES.md).
 */
export const CREDIT_REMINDER_MESSAGES: Record<LanguageCode, { title: string; body: string }> = {
  en: {
    title: '{shop}: turn on Kaapy credit',
    body: '{shop} wants to give you udhaar. Turn on Kaapy credit in the app to buy on udhaar.',
  },
  hi: {
    title: '{shop}: Kaapy क्रेडिट चालू करें',
    body: '{shop} आपको उधार देना चाहता है। उधार लेने के लिए ऐप में Kaapy क्रेडिट चालू करें।',
  },
  mr: {
    title: '{shop}: Kaapy क्रेडिट चालू करा',
    body: '{shop} तुम्हाला उधारी देऊ इच्छितो. उधारीवर घेण्यासाठी ॲपमध्ये Kaapy क्रेडिट चालू करा.',
  },
  gu: {
    title: '{shop}: Kaapy ક્રેડિટ ચાલુ કરો',
    body: '{shop} તમને ઉધાર આપવા માંગે છે. ઉધાર લેવા માટે ઍપમાં Kaapy ક્રેડિટ ચાલુ કરો.',
  },
  bn: {
    title: '{shop}: Kaapy ক্রেডিট চালু করুন',
    body: '{shop} আপনাকে ধার দিতে চায়। ধারে কিনতে অ্যাপে Kaapy ক্রেডিট চালু করুন।',
  },
  ta: {
    title: '{shop}: Kaapy கிரெடிட்டை ஆன் செய்யுங்கள்',
    body: '{shop} உங்களுக்குக் கடன் கொடுக்க விரும்புகிறது. கடனுக்கு வாங்க ஆப்பில் Kaapy கிரெடிட்டை ஆன் செய்யுங்கள்.',
  },
  te: {
    title: '{shop}: Kaapy క్రెడిట్ ఆన్ చేయండి',
    body: '{shop} మీకు అప్పు ఇవ్వాలనుకుంటోంది. అప్పుగా కొనడానికి యాప్‌లో Kaapy క్రెడిట్ ఆన్ చేయండి.',
  },
  kn: {
    title: '{shop}: Kaapy ಕ್ರೆಡಿಟ್ ಆನ್ ಮಾಡಿ',
    body: '{shop} ನಿಮಗೆ ಉದ್ರಿ ಕೊಡಲು ಬಯಸುತ್ತದೆ. ಉದ್ರಿ ತೆಗೆದುಕೊಳ್ಳಲು ಆ್ಯಪ್‌ನಲ್ಲಿ Kaapy ಕ್ರೆಡಿಟ್ ಆನ್ ಮಾಡಿ.',
  },
  ml: {
    title: '{shop}: Kaapy ക്രെഡിറ്റ് ഓൺ ചെയ്യുക',
    body: '{shop} നിങ്ങൾക്ക് കടം തരാൻ ആഗ്രഹിക്കുന്നു. കടമായി വാങ്ങാൻ ആപ്പിൽ Kaapy ക്രെഡിറ്റ് ഓൺ ചെയ്യുക.',
  },
  pa: {
    title: '{shop}: Kaapy ਕ੍ਰੈਡਿਟ ਚਾਲੂ ਕਰੋ',
    body: '{shop} ਤੁਹਾਨੂੰ ਉਧਾਰ ਦੇਣਾ ਚਾਹੁੰਦੀ ਹੈ। ਉਧਾਰ ਲੈਣ ਲਈ ਐਪ ਵਿੱਚ Kaapy ਕ੍ਰੈਡਿਟ ਚਾਲੂ ਕਰੋ।',
  },
  or: {
    title: '{shop}: Kaapy କ୍ରେଡିଟ୍ ଚାଲୁ କରନ୍ତୁ',
    body: '{shop} ଆପଣଙ୍କୁ ଉଧାର ଦେବାକୁ ଚାହେଁ। ଉଧାରରେ କିଣିବାକୁ ଆପରେ Kaapy କ୍ରେଡିଟ୍ ଚାଲୁ କରନ୍ତୁ।',
  },
  as: {
    title: '{shop}: Kaapy ক্ৰেডিট অন কৰক',
    body: '{shop}এ আপোনাক ধাৰ দিব বিচাৰে। ধাৰত কিনিবলৈ এপত Kaapy ক্ৰেডিট অন কৰক।',
  },
};

export function creditReminderMessage(shopName: string, language: LanguageCode | undefined): { title: string; body: string } {
  const template = CREDIT_REMINDER_MESSAGES[language ?? 'en'] ?? CREDIT_REMINDER_MESSAGES.en;
  return {
    body: template.body.replaceAll('{shop}', shopName),
    title: template.title.replaceAll('{shop}', shopName),
  };
}
