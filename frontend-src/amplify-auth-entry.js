/**
 * Ponto de entrada empacotado via esbuild para expor exclusivamente
 * as operações do AWS Amplify Auth v6 necessárias ao frontend estático da Doce Mel.
 */
import { Amplify } from 'aws-amplify';
import {
  signUp,
  confirmSignUp,
  resendSignUpCode,
  signIn,
  signOut,
  fetchAuthSession,
  getCurrentUser,
  fetchUserAttributes,
  resetPassword,
  confirmResetPassword,
} from 'aws-amplify/auth';

export {
  Amplify,
  signUp,
  confirmSignUp,
  resendSignUpCode,
  signIn,
  signOut,
  fetchAuthSession,
  getCurrentUser,
  fetchUserAttributes,
  resetPassword,
  confirmResetPassword,
};
