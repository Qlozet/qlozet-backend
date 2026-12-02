import {
  Controller,
  Post,
  Body,
  HttpCode,
  HttpStatus,
  Req,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBody,
  ApiOkResponse,
} from '@nestjs/swagger';
import { AuthService } from './auth.service';
import { VendorRegisterDto, CustomerRegistrationDto } from './dto';
import { RegisterResponseDto } from './dto/register-response.dto';
import {
  LoginCustomerResponseDto,
  LoginCustomerResponseWrapperDto,
  LoginDto,
  LoginVendorResponseDto,
  LoginVendorResponseWrapperDto,
  VendorUserDto,
} from './dto/login.dto';
import { GoogleLoginDto } from './dto/google-login.dto';
import { Public } from '../../common/decorators/public.decorator';
import { ChangePasswordDto } from './dto/change-password.dto';
import { PasswordResetRequestDto } from './dto/password-reset-request.dto';
import { VerifyEmailDto } from './dto/verify-email.dto';
import { ResendVerificationDto } from './dto/resend-verification.dto';
import { PasswordResetDto } from './dto/password-reset.dto';
import { VerifyResetCodeDto } from './dto/verify-reset-code.dto';
import { RefreshTokenDto } from './dto/refresh-token.dto';
import { SwitchBusinessDto } from './dto/switch-business.dto';
import { NewStoreDto, OpenStoreDto } from './dto/open-store.dto';
import { ApiResponseWrapper } from 'src/common/decorators/api-response.decorator';
import { BaseResponseDto } from 'src/common/dto/base-response.dto';

@ApiTags('Auth')
@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}
  @Post('register/vendor')
  @Public()
  @Throttle({ short: { limit: 1, ttl: 1000 }, long: { limit: 3, ttl: 60000 } })
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Register a new vendor',
    description:
      'Creates a new vendor account with business and personal information.',
  })
  @ApiBody({
    type: VendorRegisterDto,
    description: 'Vendor registration data',
    examples: {
      sample: {
        summary: 'Sample vendor registration',
        value: {
          business_name: 'Fashion Store Ltd',
          business_email: 'business@fashionstore.com',
          business_phone_number: '+2348012345678',
          personal_name: 'John Doe',
          personal_email: 'kendo@fashionstore.com',
          personal_phone_number: '+2348012345679',
          password: 'SecurePassword123',
        },
      },
    },
  })
  @ApiResponse({
    status: 201,
    description: 'Vendor registered successfully.',
    type: RegisterResponseDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Validation error or invalid data provided.',
  })
  @ApiResponse({
    status: 409,
    description: 'Email or phone number already registered.',
  })
  async registerVendor(@Body() vendorRegisterDto: VendorRegisterDto) {
    return this.authService.registerVendor(vendorRegisterDto);
  }

  // Customer Registration
  @Post('register/customer')
  @Public()
  @Throttle({ short: { limit: 1, ttl: 1000 }, long: { limit: 3, ttl: 60000 } })
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Register a new customer',
    description: 'Creates a new customer account with personal information.',
  })
  @ApiBody({
    type: CustomerRegistrationDto,
    description: 'Customer registration data',
    examples: {
      sample: {
        summary: 'Sample customer registration',
        value: {
          full_name: 'John Doe',
          phone_number: '+2348012345678',
          email: 'john.doe@example.com',
          password: 'SecurePassword123',
        },
      },
    },
  })
  @ApiResponse({
    status: 201,
    description: 'Customer registered successfully.',
    type: RegisterResponseDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Validation error or invalid data provided.',
  })
  @ApiResponse({
    status: 409,
    description: 'Email or phone number already registered.',
  })
  async registerCustomer(@Body() customerRegisterDto: CustomerRegistrationDto) {
    return this.authService.registerCustomer(customerRegisterDto);
  }

  // Vendor Login
  @Post('login/vendor')
  @Public()
  @Throttle({ short: { limit: 1, ttl: 1000 }, long: { limit: 5, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({
    type: LoginVendorResponseWrapperDto,
  })
  @ApiBody({
    description: 'Vendor login credentials.',
    schema: {
      type: 'object',
      properties: {
        email: { type: 'string', example: 'vendor@example.com' },
        password: { type: 'string', example: 'Password123!' },
      },
      required: ['email', 'password'],
    },
  })
  async loginVendor(@Body() loginDto: LoginDto) {
    return this.authService.loginVendor(loginDto.email, loginDto.password);
  }

  // Platform Admin Login
  @Post('login/platform')
  @Public()
  @Throttle({ short: { limit: 1, ttl: 1000 }, long: { limit: 5, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Platform admin login',
    description: 'Authenticate platform admin and return access token.',
  })
  @ApiBody({
    description: 'Platform admin login credentials.',
    schema: {
      type: 'object',
      properties: {
        email: { type: 'string', example: 'admin@qlozet.com' },
        password: { type: 'string', example: 'Password123!' },
      },
      required: ['email', 'password'],
    },
  })
  async loginPlatform(@Body() loginDto: LoginDto) {
    return this.authService.loginPlatform(loginDto.email, loginDto.password);
  }

  @Post('login/customer')
  @Public()
  @Throttle({ short: { limit: 1, ttl: 1000 }, long: { limit: 5, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({
    type: LoginCustomerResponseWrapperDto,
  })
  @ApiOperation({
    summary: 'Customer login',
    description: 'Authenticate customer and return access token.',
  })
  @ApiBody({
    description: 'Customer login credentials.',
    schema: {
      type: 'object',
      properties: {
        email: { type: 'string', example: 'customer@example.com' },
        password: { type: 'string', example: 'SecurePassword123' },
      },
      required: ['email', 'password'],
    },
  })
  async loginCustomer(@Body() loginDto: LoginDto) {
    return this.authService.loginCustomer(loginDto.email, loginDto.password);
  }
  @Post('google')
  @Public()
  @Throttle({ short: { limit: 1, ttl: 1000 }, long: { limit: 10, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Customer sign-in with Google',
    description:
      'Verifies a Google ID token and signs the customer in, creating the ' +
      'account on first use. Returns the same token pair as a password login.',
  })
  async loginWithGoogle(@Body() dto: GoogleLoginDto) {
    return this.authService.loginWithGoogle(dto.id_token, dto.ref);
  }

  // ✅ Verify Email
  @Post('verify-email')
  @Public()
  // Six digits can be guessed: a few tries a minute per address.
  @Throttle({ short: { limit: 1, ttl: 1000 }, long: { limit: 10, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Verify user email',
    description: 'Verify email using a token sent to user email address.',
  })
  @ApiBody({
    type: VerifyEmailDto,
    description: 'Email verification token',
  })
  async verifyEmail(@Body() verifyEmailDto: VerifyEmailDto) {
    return this.authService.verifyEmail(
      verifyEmailDto.token,
      verifyEmailDto.email,
    );
  }

  // ✅ Resend Verification Email
  @Post('resend-verification')
  @Public()
  @Throttle({ short: { limit: 1, ttl: 1000 }, long: { limit: 5, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Resend verification email',
    description: 'Resends verification link to user email address.',
  })
  @ApiBody({
    type: ResendVerificationDto,
  })
  async resendVerificationEmail(
    @Body() resendVerificationDto: ResendVerificationDto,
  ) {
    return this.authService.resendVerificationEmail(
      resendVerificationDto.email,
    );
  }

  // ✅ Request Password Reset (emails a 6-digit code)
  @Post('forgot-password')
  @Public()
  @Throttle({ short: { limit: 1, ttl: 1000 }, long: { limit: 3, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Request password reset',
    description:
      'Emails a 6-digit reset code to the account if it exists. Always returns the same message (enumeration-safe).',
  })
  @ApiBody({
    type: PasswordResetRequestDto,
  })
  async requestPasswordReset(
    @Body() passwordResetRequestDto: PasswordResetRequestDto,
  ) {
    return this.authService.requestPasswordReset(passwordResetRequestDto.email);
  }

  // ✅ Verify the reset code (gates the "set new password" screen; does not consume it)
  @Post('verify-reset-code')
  @Public()
  @Throttle({ short: { limit: 1, ttl: 1000 }, long: { limit: 5, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Verify a password reset code',
    description:
      'Checks the emailed code without consuming it, so the client can reveal the new-password step. Locks after too many wrong attempts.',
  })
  @ApiBody({
    type: VerifyResetCodeDto,
  })
  async verifyResetCode(@Body() dto: VerifyResetCodeDto) {
    return this.authService.verifyResetCode(dto.email, dto.code);
  }

  // ✅ Reset Password (with the emailed code)
  @Post('reset-password')
  @Public()
  @Throttle({ short: { limit: 1, ttl: 1000 }, long: { limit: 5, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Reset password using the emailed code',
    description:
      'Sets a new password after the emailed 6-digit code is verified. The code is single-use and cleared on success.',
  })
  @ApiBody({
    type: PasswordResetDto,
  })
  async resetPassword(@Body() passwordResetDto: PasswordResetDto) {
    const { email, code, newPassword } = passwordResetDto;
    return this.authService.resetPassword(email, code, newPassword);
  }

  // ✅ Change Password (Authenticated)
  @Post('change-password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Change current password',
    description: 'Change user password after authentication.',
  })
  @ApiBody({
    type: ChangePasswordDto,
  })
  async changePassword(
    @Body() changePasswordDto: ChangePasswordDto,
    @Req() req: any,
  ) {
    return this.authService.changePassword(req.user.id, changePasswordDto);
  }

  // A signed-in shopper opens a store on the same email and password.
  @Post('open-store')
  @HttpCode(HttpStatus.CREATED)
  @Throttle({ short: { limit: 1, ttl: 1000 }, long: { limit: 3, ttl: 60000 } })
  @ApiOperation({
    summary: 'Open a store from a shopping account',
    description:
      'Creates the store account (same email, number and password) for the signed-in shopper. They then sign in to the vendor app with the same details.',
  })
  @ApiBody({ type: OpenStoreDto })
  async openStore(@Body() dto: OpenStoreDto, @Req() req: any) {
    return this.authService.openStoreForCustomer(req.user.id, dto);
  }

  // A signed-in store account opens a store it owns. No @Roles on purpose:
  // someone removed from their only team has no active store, and the roles
  // guard would refuse them. The service checks the account type.
  @Post('new-store')
  @HttpCode(HttpStatus.CREATED)
  @Throttle({ short: { limit: 1, ttl: 1000 }, long: { limit: 3, ttl: 60000 } })
  @ApiOperation({
    summary: 'Open another store on this login',
    description:
      'Creates a store owned by the signed-in vendor account and makes it the active store. Their memberships of other stores are unchanged.',
  })
  @ApiBody({ type: NewStoreDto })
  async newStore(@Body() dto: NewStoreDto, @Req() req: any) {
    return this.authService.openAnotherStore(req.user.id, dto);
  }

  // ✅ Switch Business (Authenticated)
  @Post('switch-business')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Switch active business',
    description:
      'Switch the active business context for a vendor user who belongs to multiple businesses.',
  })
  @ApiBody({ type: SwitchBusinessDto })
  async switchBusiness(@Body() dto: SwitchBusinessDto, @Req() req: any) {
    return this.authService.switchBusiness(req.user.id, dto.business_id);
  }

  @Public()
  @Post('refresh')
  async refresh(@Body() dto: RefreshTokenDto) {
    const tokens = await this.authService.refreshTokens(
      dto.userId,
      dto.refreshToken,
    ); //
    return { message: 'Token refreshed successfully', data: tokens };
  }
}
