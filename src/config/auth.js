
import dotenv from 'dotenv';
dotenv.config();

const jwtConfig = {
    accessToken: process.env.JWT_ACCESS_SECRET,
    refreshToken: process.env.JWT_REFRESH_SECRET,
    resetPasswordToken: process.env.JWT_RESET_PASSWORD_SECRET,
};

const expireIn = {
    accessToken: process.env.JWT_ACCESS_TOKEN_EXPIRE,
    refreshToken: process.env.JWT_REFRESH_TOKEN_EXPIRE,
    resetPasswordToken: process.env.resetPasswordToken,
};

if (process.env.NODE_ENV === 'production') {
    for (const [name, secret] of Object.entries(jwtConfig)) {
        if (!secret || Buffer.byteLength(secret, 'utf8') < 32) {
            throw new Error(
                `Missing or insufficient JWT secret: ${name}`
            );
        }
    }

    if (new Set(Object.values(jwtConfig)).size !== 3) {
        throw new Error('JWT secrets must be unique');
    }

    for (const [name, duration] of Object.entries(expireIn)) {
        if (!duration || !/^[1-9]\d*[smhd]$/.test(duration)) {
            throw new Error(
                `Invalid JWT expiration configuration: ${name}`
            );
        }
    }
}

export { jwtConfig, expireIn };
