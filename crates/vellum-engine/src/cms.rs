//! Building the signature value itself, for a key we hold.
//!
//! [`crate::sign`] reserves the space and says what has to be signed; this
//! turns that digest into the CMS `SignedData` that goes in the space. The two
//! are separate on purpose — a certified provider returns a `SignedData` of
//! its own and never comes through here.
//!
//! What PAdES asks for beyond a plain CMS signature (ETSI EN 319 142, and
//! CAdES before it) is that the signed attributes carry a reference to the
//! signing certificate. Without it a signature is bound to a key but not to an
//! identity: anyone holding a certificate for that key could claim it. The
//! attribute is `signing-certificate-v2`, and it is why this module builds the
//! attributes rather than taking the defaults.
//!
//! The key never leaves this function, and the document never enters it.

use cms::attr::SigningTime;
use cms::builder::{create_signing_time_attribute, SignedDataBuilder, SignerInfoBuilder};
use cms::cert::CertificateChoices;
use cms::content_info::ContentInfo;
use cms::signed_data::{EncapsulatedContentInfo, SignerIdentifier};
use const_oid::db::rfc5911::ID_DATA;
use der::asn1::{OctetString, SetOfVec, UtcTime};
use der::{Any, Decode, Encode, Sequence};
use rsa::pkcs1v15::SigningKey;
use rsa::pkcs8::DecodePrivateKey;
use rsa::rand_core::{CryptoRng, UnwrapErr};
use rsa::PrivateKey;
use sha2::{Digest, Sha256};
use x509_cert::attr::Attribute;
use x509_cert::serial_number::SerialNumber;
use x509_cert::spki::AlgorithmIdentifierOwned;
use x509_cert::Certificate;

/// `id-aa-signingCertificateV2`, RFC 5035 §3.
const SIGNING_CERTIFICATE_V2: const_oid::ObjectIdentifier =
    const_oid::ObjectIdentifier::new_unwrap("1.2.840.113549.1.9.16.2.47");
/// `id-sha256`, the digest everything here uses.
const SHA_256: const_oid::ObjectIdentifier =
    const_oid::ObjectIdentifier::new_unwrap("2.16.840.1.101.3.4.2.1");

/// One certificate, identified by the hash of it.
///
/// The hash algorithm is `DEFAULT id-sha256`, so a SHA-256 one is left out —
/// and encoding a DEFAULT value is not merely redundant in DER, it is invalid.
#[derive(Sequence)]
struct EssCertIdV2 {
    cert_hash: OctetString,
}

#[derive(Sequence)]
struct SigningCertificateV2 {
    certs: Vec<EssCertIdV2>,
}

fn algorithm(oid: const_oid::ObjectIdentifier) -> AlgorithmIdentifierOwned {
    AlgorithmIdentifierOwned {
        oid,
        parameters: None,
    }
}

/// The attribute binding this signature to the certificate that made it.
fn signing_certificate(certificate: &Certificate) -> Result<Attribute, String> {
    let encoded = certificate
        .to_der()
        .map_err(|error| format!("cannot re-encode the certificate: {error}"))?;
    let hash = Sha256::digest(&encoded);

    let value = SigningCertificateV2 {
        certs: vec![EssCertIdV2 {
            cert_hash: OctetString::new(hash.as_slice())
                .map_err(|error| format!("cannot encode the certificate hash: {error}"))?,
        }],
    }
    .to_der()
    .map_err(|error| format!("cannot encode the signing certificate: {error}"))?;

    let mut values = SetOfVec::new();
    values
        .insert(
            Any::from_der(&value)
                .map_err(|error| format!("cannot encode the signing certificate: {error}"))?,
        )
        .map_err(|error| format!("cannot encode the signing certificate: {error}"))?;

    Ok(Attribute {
        oid: SIGNING_CERTIFICATE_V2,
        values,
    })
}

/// When the signature was made, as the caller states it rather than as this
/// machine's clock happens to read.
fn signing_time(iso: &str) -> Result<Attribute, String> {
    let Some(time) = parse_iso(iso) else {
        // The clock of the machine building the signature is a defensible
        // fallback; a wrong date silently written as if it were the caller's
        // is not.
        return create_signing_time_attribute()
            .map_err(|error| format!("cannot encode the signing time: {error}"));
    };

    let utc = UtcTime::from_unix_duration(std::time::Duration::from_secs(time))
        .map_err(|error| format!("cannot encode the signing time: {error}"))?;
    let mut values = SetOfVec::new();
    values
        .insert(
            Any::from_der(
                &SigningTime::UtcTime(utc)
                    .to_der()
                    .map_err(|error| format!("cannot encode the signing time: {error}"))?,
            )
            .map_err(|error| format!("cannot encode the signing time: {error}"))?,
        )
        .map_err(|error| format!("cannot encode the signing time: {error}"))?;

    Ok(Attribute {
        oid: const_oid::db::rfc5911::ID_SIGNING_TIME,
        values,
    })
}

/// Seconds since the epoch for an ISO 8601 instant in UTC.
pub(crate) fn parse_iso(iso: &str) -> Option<u64> {
    let digits: Vec<u32> = iso
        .chars()
        .take_while(|character| *character != '+' && *character != 'Z')
        .filter(|character| character.is_ascii_digit())
        .map(|character| character.to_digit(10).unwrap_or(0))
        .collect();
    if digits.len() < 14 {
        return None;
    }
    let number = |from: usize, len: usize| -> u64 {
        digits[from..from + len]
            .iter()
            .fold(0u64, |total, digit| total * 10 + u64::from(*digit))
    };

    let (year, month, day) = (number(0, 4), number(4, 2), number(6, 2));
    let (hour, minute, second) = (number(8, 2), number(10, 2), number(12, 2));
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }

    // Days since the epoch, by the civil-calendar algorithm — no dependency on
    // a date library for one conversion.
    let year = if month <= 2 { year - 1 } else { year };
    let era = year / 400;
    let year_of_era = year - era * 400;
    let day_of_year = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    let days = era * 146_097 + day_of_era - 719_468;

    Some(days * 86_400 + hour * 3_600 + minute * 60 + second)
}

/// Turn a digest into the CMS `SignedData` that goes into the document.
///
/// `certificates` is the signer's certificate first, then any chain. The key
/// is PKCS#8 DER, and the certificates are DER — not a PKCS#12 bundle, whose
/// parsing in Rust is not something to put under a signature.
pub fn sign_cms(
    digest: &[u8],
    key: &[u8],
    certificates: &[Vec<u8>],
    signed_at: &str,
) -> Result<Vec<u8>, String> {
    // `UnwrapErr` because cms takes an infallible generator. The operating
    // system's generator only fails when the platform has none at all, and
    // signing without one is not an option.
    sign_cms_with_rng(
        digest,
        key,
        certificates,
        signed_at,
        &mut UnwrapErr(getrandom::SysRng),
    )
}

/// {@link sign_cms} with the generator named, so a test can watch it being used.
///
/// The generator BLINDS the private-key operation. Without one the timing of
/// that operation leaks information about the key (RUSTSEC-2023-0071), and
/// here it runs on a digest a caller can influence and repeat. rsa 0.10 also
/// blinds a plain `Signer` call, but only through its `getrandom` feature:
/// passing the generator here keeps the blinding whatever features end up
/// enabled. The signature itself is unchanged, since PKCS#1 v1.5 is
/// deterministic, so nothing downstream can tell when it is lost. The test
/// counts the bytes drawn.
pub(crate) fn sign_cms_with_rng<R: CryptoRng + ?Sized>(
    digest: &[u8],
    key: &[u8],
    certificates: &[Vec<u8>],
    signed_at: &str,
    rng: &mut R,
) -> Result<Vec<u8>, String> {
    let Some((signer_der, chain)) = certificates.split_first() else {
        return Err("signing needs at least the signer's certificate".to_string());
    };

    let private_key = PrivateKey::from_pkcs8_der(key)
        .map_err(|error| format!("cannot read the private key: {error}"))?;
    let signing_key = SigningKey::<Sha256>::new(private_key);

    let signer = Certificate::from_der(signer_der)
        .map_err(|error| format!("cannot read the signer's certificate: {error}"))?;
    let serial: SerialNumber = signer.tbs_certificate().serial_number().clone();
    let sid = SignerIdentifier::IssuerAndSerialNumber(cms::cert::IssuerAndSerialNumber {
        issuer: signer.tbs_certificate().issuer().clone(),
        serial_number: serial,
    });

    // Detached: the document is not carried in the signature, only its digest.
    let content = EncapsulatedContentInfo {
        econtent_type: ID_DATA,
        econtent: None,
    };

    let mut signer_info = SignerInfoBuilder::new(sid, algorithm(SHA_256), &content, Some(digest))
        .map_err(|error| format!("cannot start the signature: {error}"))?;
    signer_info
        .add_signed_attribute(signing_time(signed_at)?)
        .map_err(|error| format!("cannot add the signing time: {error}"))?;
    signer_info
        .add_signed_attribute(signing_certificate(&signer)?)
        .map_err(|error| format!("cannot add the signing certificate: {error}"))?;

    let mut builder = SignedDataBuilder::new(&content);
    builder
        .add_digest_algorithm(algorithm(SHA_256))
        .map_err(|error| format!("cannot declare the digest algorithm: {error}"))?;
    builder
        .add_certificate(CertificateChoices::Certificate(signer))
        .map_err(|error| format!("cannot carry the signer's certificate: {error}"))?;
    for certificate in chain {
        let certificate = Certificate::from_der(certificate)
            .map_err(|error| format!("cannot read a chain certificate: {error}"))?;
        builder
            .add_certificate(CertificateChoices::Certificate(certificate))
            .map_err(|error| format!("cannot carry a chain certificate: {error}"))?;
    }
    builder
        .add_signer_info_with_rng::<_, rsa::pkcs1v15::Signature, _>(signer_info, &signing_key, rng)
        .map_err(|error| format!("cannot sign: {error}"))?;

    let signed: ContentInfo = builder
        .build()
        .map_err(|error| format!("cannot assemble the signature: {error}"))?;
    signed
        .to_der()
        .map_err(|error| format!("cannot encode the signature: {error}"))
}

#[cfg(test)]
pub(crate) mod tests {
    use std::str::FromStr;
    use std::time::Duration;

    use der::asn1::BitString;
    use getrandom::SysRng;
    use rsa::pkcs8::EncodePrivateKey;
    use rsa::signature::Verifier;
    use x509_cert::builder::profile::BuilderProfile;
    use x509_cert::builder::{Builder, CertificateBuilder};
    use x509_cert::certificate::TbsCertificate;
    use x509_cert::ext::pkix::{
        AuthorityKeyIdentifier, BasicConstraints, KeyUsage, KeyUsages, SubjectKeyIdentifier,
    };
    use x509_cert::ext::{Extension, ToExtension};
    use x509_cert::name::Name;
    use x509_cert::spki::{SubjectPublicKeyInfoOwned, SubjectPublicKeyInfoRef};
    use x509_cert::time::Validity;

    use super::*;

    /// The certificates the tests issue, each with the extensions its role
    /// carries. x509-cert ships CA/B Forum TLS and DevID profiles only, and
    /// neither makes a certificate that signs documents.
    pub(crate) enum TestProfile {
        /// A self-signed authority.
        Root { subject: Name },
        /// An authority under another, limited to `path_len` levels below it.
        Authority {
            issuer: Name,
            subject: Name,
            path_len: Option<u8>,
        },
        /// A certificate that signs documents.
        Leaf { issuer: Name, subject: Name },
        /// An existing certificate issued again, carrying exactly `extensions`.
        Reissue {
            issuer: Name,
            subject: Name,
            extensions: Vec<Extension>,
        },
    }

    impl BuilderProfile for TestProfile {
        fn get_issuer(&self, subject: &Name) -> Name {
            match self {
                Self::Root { .. } => subject.clone(),
                Self::Authority { issuer, .. }
                | Self::Leaf { issuer, .. }
                | Self::Reissue { issuer, .. } => issuer.clone(),
            }
        }

        fn get_subject(&self) -> Name {
            match self {
                Self::Root { subject }
                | Self::Authority { subject, .. }
                | Self::Leaf { subject, .. }
                | Self::Reissue { subject, .. } => subject.clone(),
            }
        }

        fn build_extensions(
            &self,
            spk: SubjectPublicKeyInfoRef<'_>,
            issuer_spk: SubjectPublicKeyInfoRef<'_>,
            tbs: &TbsCertificate,
        ) -> x509_cert::builder::Result<Vec<Extension>> {
            if let Self::Reissue { extensions, .. } = self {
                return Ok(extensions.clone());
            }
            let subject = tbs.subject();
            let mut extensions = Vec::new();
            let identifier = SubjectKeyIdentifier::try_from(spk)?;
            extensions.push((&identifier).to_extension(subject, &extensions)?);
            if !matches!(self, Self::Root { .. }) {
                let authority = AuthorityKeyIdentifier::try_from(issuer_spk)?;
                extensions.push((&authority).to_extension(subject, &extensions)?);
            }
            let (ca, path_len_constraint, usage) = match self {
                Self::Root { .. } => (true, None, KeyUsages::KeyCertSign | KeyUsages::CRLSign),
                Self::Authority { path_len, .. } => {
                    (true, *path_len, KeyUsages::KeyCertSign | KeyUsages::CRLSign)
                }
                Self::Leaf { .. } | Self::Reissue { .. } => (
                    false,
                    None,
                    KeyUsages::DigitalSignature | KeyUsages::NonRepudiation,
                ),
            };
            let constraints = BasicConstraints {
                ca,
                path_len_constraint,
            };
            extensions.push((&constraints).to_extension(subject, &extensions)?);
            extensions.push((&KeyUsage(usage)).to_extension(subject, &extensions)?);
            Ok(extensions)
        }
    }

    /// The public key of a private one, in the shape a certificate carries.
    fn spki(private_key: &PrivateKey) -> SubjectPublicKeyInfoOwned {
        let public = rsa::pkcs1::EncodeRsaPublicKey::to_pkcs1_der(&private_key.to_public_key())
            .expect("a public key");
        SubjectPublicKeyInfoOwned {
            algorithm: AlgorithmIdentifierOwned {
                oid: const_oid::db::rfc5912::RSA_ENCRYPTION,
                parameters: Some(Any::null()),
            },
            subject_public_key: BitString::new(0, public.as_bytes()).expect("a bit string"),
        }
    }

    /// A fixed window rather than one relative to the clock, so a test that
    /// judges a certificate at a stated instant stays deterministic.
    fn validity() -> Validity {
        let at = |seconds| {
            x509_cert::time::Time::UtcTime(
                der::asn1::UtcTime::from_unix_duration(Duration::from_secs(seconds))
                    .expect("a date"),
            )
        };
        Validity::new(
            at(1_577_836_800), // 2020-01-01
            at(2_051_222_400), // 2035-01-01
        )
    }

    /// A throwaway authority and a signing certificate under it.
    ///
    /// Two levels rather than one, because a self-signed root is not allowed
    /// to sign documents — it is marked for signing certificates — and a
    /// fixture that ignored that would hide the check that says so.
    ///
    /// Built once: two RSA keys are slow, and nothing here needs them fresh.
    /// No private key is checked into the repository this way.
    static AUTHORITY_KEY: std::sync::OnceLock<Vec<u8>> = std::sync::OnceLock::new();

    /// The authority's own key, for a test that has to answer as it.
    pub(crate) fn authority_key() -> Vec<u8> {
        key_and_chain();
        AUTHORITY_KEY.get().expect("the chain was built").clone()
    }

    pub(crate) fn key_and_chain() -> (Vec<u8>, Vec<u8>, Vec<u8>) {
        static CHAIN: std::sync::OnceLock<(Vec<u8>, Vec<u8>, Vec<u8>)> = std::sync::OnceLock::new();

        CHAIN
            .get_or_init(|| {
                let mut rng = SysRng;
                let authority_key = PrivateKey::new(&mut rng, 2048).expect("a key");
                let authority_signing = SigningKey::<Sha256>::new(authority_key.clone());
                let authority_name =
                    Name::from_str("CN=Vellum Test Authority,O=Vellum").expect("a name");

                let authority: Certificate = CertificateBuilder::new(
                    TestProfile::Root {
                        subject: authority_name.clone(),
                    },
                    SerialNumber::from(1u32),
                    validity(),
                    spki(&authority_key),
                )
                .expect("a builder")
                .build::<_, rsa::pkcs1v15::Signature>(&authority_signing)
                .expect("a certificate");

                let signing_key = PrivateKey::new(&mut rng, 2048).expect("a key");
                let mut builder = CertificateBuilder::new(
                    TestProfile::Leaf {
                        issuer: authority_name,
                        subject: Name::from_str("CN=Vellum Test Signer,O=Vellum").expect("a name"),
                    },
                    SerialNumber::from(2u32),
                    validity(),
                    spki(&signing_key),
                )
                .expect("a builder");
                // A responder to ask about it, so the revocation path has a
                // real certificate to read an address out of.
                builder
                    .add_extension(&x509_cert::ext::pkix::AuthorityInfoAccessSyntax(vec![
                        x509_cert::ext::pkix::AccessDescription {
                            access_method: const_oid::ObjectIdentifier::new_unwrap(
                                "1.3.6.1.5.5.7.48.1",
                            ),
                            access_location:
                                x509_cert::ext::pkix::name::GeneralName::UniformResourceIdentifier(
                                    der::asn1::Ia5String::new("http://ocsp.vellum.test/")
                                        .expect("a url"),
                                ),
                        },
                    ]))
                    .expect("the extension is added");
                let signer: Certificate = builder
                    .build::<_, rsa::pkcs1v15::Signature>(&authority_signing)
                    .expect("a certificate");

                AUTHORITY_KEY
                    .set(
                        authority_key
                            .to_pkcs8_der()
                            .expect("the key encodes")
                            .as_bytes()
                            .to_vec(),
                    )
                    .ok();

                (
                    signing_key
                        .to_pkcs8_der()
                        .expect("the key encodes")
                        .as_bytes()
                        .to_vec(),
                    signer.to_der().expect("the certificate encodes"),
                    authority.to_der().expect("the certificate encodes"),
                )
            })
            .clone()
    }

    /// An authority with nothing to do with the one above, for tests that need
    /// an anchor that should confer no trust.
    pub(crate) fn unrelated_authority() -> Vec<u8> {
        static OTHER: std::sync::OnceLock<Vec<u8>> = std::sync::OnceLock::new();

        OTHER
            .get_or_init(|| {
                let mut rng = SysRng;
                let key = PrivateKey::new(&mut rng, 2048).expect("a key");
                let certificate: Certificate = CertificateBuilder::new(
                    TestProfile::Root {
                        subject: Name::from_str("CN=Somebody Else,O=Elsewhere").expect("a name"),
                    },
                    SerialNumber::from(9u32),
                    validity(),
                    spki(&key),
                )
                .expect("a builder")
                .build::<_, rsa::pkcs1v15::Signature>(&SigningKey::<Sha256>::new(key.clone()))
                .expect("a certificate");
                certificate.to_der().expect("the certificate encodes")
            })
            .clone()
    }

    /// A fresh 2048-bit key, PKCS#8 DER.
    pub(crate) fn fresh_key() -> PrivateKey {
        PrivateKey::new(&mut SysRng, 2048).expect("a key")
    }

    /// The public half of a PKCS#8 key, as a certificate carries it.
    pub(crate) fn spki_of(key: &[u8]) -> SubjectPublicKeyInfoOwned {
        spki(&PrivateKey::from_pkcs8_der(key).expect("a key"))
    }

    pub(crate) fn pkcs8(key: &PrivateKey) -> Vec<u8> {
        key.to_pkcs8_der()
            .expect("the key encodes")
            .as_bytes()
            .to_vec()
    }

    /// A validity window from `from` to `until`, seconds since the epoch.
    pub(crate) fn window(from: u64, until: u64) -> Validity {
        let at = |seconds| {
            x509_cert::time::Time::UtcTime(
                der::asn1::UtcTime::from_unix_duration(Duration::from_secs(seconds))
                    .expect("a date"),
            )
        };
        Validity::new(at(from), at(until))
    }

    /// A certificate the test authority issues: a leaf, or with `ca` set an
    /// authority of its own limited to `path_len` levels below it, carrying
    /// `public` and whatever `extend` adds.
    pub(crate) fn issued(
        subject: &str,
        serial: u32,
        public: SubjectPublicKeyInfoOwned,
        validity: Validity,
        ca: Option<Option<u8>>,
        extend: impl FnOnce(&mut CertificateBuilder<TestProfile>),
    ) -> Vec<u8> {
        issued_by(
            &authority_key(),
            "CN=Vellum Test Authority,O=Vellum",
            subject,
            serial,
            public,
            validity,
            ca,
            extend,
        )
    }

    /// {@link issued}, by any issuer.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn issued_by(
        issuer_key: &[u8],
        issuer_name: &str,
        subject: &str,
        serial: u32,
        public: SubjectPublicKeyInfoOwned,
        validity: Validity,
        ca: Option<Option<u8>>,
        extend: impl FnOnce(&mut CertificateBuilder<TestProfile>),
    ) -> Vec<u8> {
        let signing =
            SigningKey::<Sha256>::new(PrivateKey::from_pkcs8_der(issuer_key).expect("a key"));
        let issuer = Name::from_str(issuer_name).expect("a name");
        let subject = Name::from_str(subject).expect("a name");
        let profile = match ca {
            Some(path_len) => TestProfile::Authority {
                issuer,
                subject,
                path_len,
            },
            None => TestProfile::Leaf { issuer, subject },
        };
        let mut builder =
            CertificateBuilder::new(profile, SerialNumber::from(serial), validity, public)
                .expect("a builder");
        extend(&mut builder);
        let certificate: Certificate = builder
            .build::<_, rsa::pkcs1v15::Signature>(&signing)
            .expect("a certificate");
        certificate.to_der().expect("the certificate encodes")
    }

    /// A timestamp authority under the test authority: its key and its
    /// certificate, marked for timestamping as RFC 3161 §2.3 requires.
    pub(crate) fn timestamp_authority() -> (Vec<u8>, Vec<u8>) {
        static TSA: std::sync::OnceLock<(Vec<u8>, Vec<u8>)> = std::sync::OnceLock::new();
        TSA.get_or_init(|| {
            let key = fresh_key();
            let certificate = issued(
                "CN=Vellum Test Timestamps,O=Vellum",
                5,
                spki(&key),
                validity(),
                None,
                |builder| {
                    builder
                        .add_extension(&x509_cert::ext::pkix::ExtendedKeyUsage(vec![
                            const_oid::ObjectIdentifier::new_unwrap("1.3.6.1.5.5.7.3.8"),
                        ]))
                        .expect("the extension is added");
                },
            );
            (pkcs8(&key), certificate)
        })
        .clone()
    }

    /// A self-signed certificate copying the test authority's subject and
    /// serial number, with a key of its own: what anybody can make from a
    /// published root. Its key, and the certificate.
    pub(crate) fn authority_clone() -> (Vec<u8>, Vec<u8>) {
        let (_, _, authority) = key_and_chain();
        let authority = Certificate::from_der(&authority).expect("the authority");
        let key = fresh_key();
        let certificate: Certificate = CertificateBuilder::new(
            // Self-issued, and allowed to sign documents.
            TestProfile::Leaf {
                issuer: authority.tbs_certificate().subject().clone(),
                subject: authority.tbs_certificate().subject().clone(),
            },
            authority.tbs_certificate().serial_number().clone(),
            validity(),
            spki(&key),
        )
        .expect("a builder")
        .build::<_, rsa::pkcs1v15::Signature>(&SigningKey::<Sha256>::new(key.clone()))
        .expect("a certificate");
        (
            pkcs8(&key),
            certificate.to_der().expect("the certificate encodes"),
        )
    }

    /// The signing half of the chain, for tests that do not care about trust.
    pub(crate) fn key_and_certificate() -> (Vec<u8>, Vec<u8>) {
        let (key, certificate, _) = key_and_chain();
        (key, certificate)
    }

    fn signed() -> (Vec<u8>, [u8; 32], Vec<u8>) {
        let (key, certificate) = key_and_certificate();
        let digest = [0x42; 32];
        let cms = sign_cms(
            &digest,
            &key,
            std::slice::from_ref(&certificate),
            "2026-09-04T14:30:00Z",
        )
        .expect("signing should succeed");
        (cms, digest, certificate)
    }

    /// A generator that counts what is drawn from it, delegating to a real one.
    struct CountingRng {
        draws: usize,
        inner: UnwrapErr<SysRng>,
    }

    impl rsa::rand_core::TryRng for CountingRng {
        type Error = std::convert::Infallible;

        fn try_next_u32(&mut self) -> Result<u32, Self::Error> {
            self.draws += 1;
            self.inner.try_next_u32()
        }
        fn try_next_u64(&mut self) -> Result<u64, Self::Error> {
            self.draws += 1;
            self.inner.try_next_u64()
        }
        fn try_fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), Self::Error> {
            self.draws += 1;
            self.inner.try_fill_bytes(dest)
        }
    }

    impl rsa::rand_core::TryCryptoRng for CountingRng {}

    /// The private-key operation must be BLINDED.
    ///
    /// RUSTSEC-2023-0071: the timing of an unblinded private-key operation
    /// leaks information about the key, here on a digest a caller can
    /// influence and repeat. `rsa` blinds only with a generator, and a plain
    /// `Signer` call gets one only through rsa's `getrandom` feature.
    ///
    /// Nothing about the OUTPUT says whether it happened: PKCS#1 v1.5 is
    /// deterministic and blinding cancels out. The only honest witness is that
    /// randomness was actually drawn.
    #[test]
    fn the_private_key_operation_is_blinded() {
        let (key, certificate) = key_and_certificate();
        let mut rng = CountingRng {
            draws: 0,
            inner: UnwrapErr(SysRng),
        };

        let cms = sign_cms_with_rng(
            &[0x42; 32],
            &key,
            std::slice::from_ref(&certificate),
            "2026-09-04T14:30:00Z",
            &mut rng,
        )
        .expect("signing should succeed");

        assert!(
            rng.draws > 0,
            "the signature was produced without drawing any randomness, so the \
             private-key operation was not blinded"
        );
        assert!(!cms.is_empty());
    }

    /// The signature has to verify — and it is verified here through the
    /// verifying half of the crate, not by re-running the code that made it.
    #[test]
    fn the_signature_verifies_against_the_certificate() {
        let (cms, _, certificate) = signed();

        let content = ContentInfo::from_der(&cms).expect("a content info");
        let data = content
            .content
            .decode_as::<cms::signed_data::SignedData>()
            .expect("signed data");
        let signer = data.signer_infos.0.as_slice().first().expect("a signer");

        // What was signed is the DER of the signed attributes, tagged as a SET
        // rather than with the implicit [0] they carry inside the structure.
        let attributes = signer
            .signed_attrs
            .as_ref()
            .expect("signed attributes")
            .to_der()
            .expect("encodable");

        let certificate = Certificate::from_der(&certificate).expect("the certificate");
        let spki = certificate
            .tbs_certificate()
            .subject_public_key_info()
            .to_der()
            .expect("the public key encodes");
        let public_key = rsa::PublicKey::try_from(
            rsa::pkcs8::SubjectPublicKeyInfoRef::from_der(&spki).expect("a public key"),
        )
        .expect("an RSA key");

        rsa::pkcs1v15::VerifyingKey::<Sha256>::new(public_key)
            .verify(
                &attributes,
                &rsa::pkcs1v15::Signature::try_from(signer.signature.as_bytes())
                    .expect("a signature"),
            )
            .expect("the signature must verify");
    }

    /// The digest of the document has to be what the signature commits to.
    /// A signature over the right structure but the wrong digest would verify
    /// and mean nothing.
    #[test]
    fn the_message_digest_is_the_documents_own() {
        let (cms, digest, _) = signed();

        let content = ContentInfo::from_der(&cms).expect("a content info");
        let data = content
            .content
            .decode_as::<cms::signed_data::SignedData>()
            .expect("signed data");
        let signer = data.signer_infos.0.as_slice().first().expect("a signer");
        let attributes = signer.signed_attrs.as_ref().expect("signed attributes");

        let carried = attributes
            .iter()
            .find(|attribute| attribute.oid == const_oid::db::rfc5911::ID_MESSAGE_DIGEST)
            .and_then(|attribute| attribute.values.as_slice().first())
            .map(|value| value.value().to_vec())
            .expect("a message digest");

        assert_eq!(
            OctetString::from_der(&[&[0x04, carried.len() as u8][..], &carried[..]].concat())
                .map(|octets| octets.as_bytes().to_vec())
                .unwrap_or(carried),
            digest.to_vec(),
            "the signature commits to the document's digest"
        );
    }

    /// PAdES requires the signature to name the certificate that made it.
    /// Without it a signature is bound to a key but not to an identity.
    #[test]
    fn the_signing_certificate_is_named() {
        let (cms, _, certificate) = signed();

        let content = ContentInfo::from_der(&cms).expect("a content info");
        let data = content
            .content
            .decode_as::<cms::signed_data::SignedData>()
            .expect("signed data");
        let signer = data.signer_infos.0.as_slice().first().expect("a signer");
        let attribute = signer
            .signed_attrs
            .as_ref()
            .expect("signed attributes")
            .iter()
            .find(|attribute| attribute.oid == SIGNING_CERTIFICATE_V2)
            .expect("the signing certificate attribute");

        let value = attribute.values.as_slice().first().expect("a value");
        let hash = Sha256::digest(&certificate);
        assert!(
            value
                .value()
                .windows(hash.len())
                .any(|window| window == hash.as_slice()),
            "it has to hold the hash of the certificate that signed"
        );
    }

    #[test]
    fn the_certificate_travels_with_the_signature() {
        let (cms, _, _) = signed();
        let content = ContentInfo::from_der(&cms).expect("a content info");
        let data = content
            .content
            .decode_as::<cms::signed_data::SignedData>()
            .expect("signed data");

        assert_eq!(
            data.certificates.map(|set| set.0.len()),
            Some(1),
            "a verifier needs the certificate, and cannot be assumed to have it"
        );
    }

    #[test]
    fn refuses_to_sign_without_a_certificate() {
        let (key, _) = key_and_certificate();
        let error = sign_cms(&[0x42; 32], &key, &[], "2026-09-04T14:30:00Z")
            .expect_err("there is nothing to sign as");
        assert!(error.contains("certificate"), "got {error:?}");
    }

    #[test]
    fn refuses_a_key_it_cannot_read() {
        let error = sign_cms(
            &[0x42; 32],
            b"not a key",
            &[vec![0]],
            "2026-09-04T14:30:00Z",
        )
        .expect_err("that is not a key");
        assert!(error.contains("private key"), "got {error:?}");
    }

    /// Write the fixture the TypeScript tests use.
    ///
    /// They need a real CMS to hang a timestamp on, and an authority to accept
    /// as an anchor, and cannot build either: minting a certificate is not
    /// something Node does. Both files are public by nature — a signature and
    /// certificates, no private key — so they are safe to keep in the
    /// repository.
    ///
    ///     cargo test -p vellum-engine write_the_typescript_fixture -- --ignored
    #[test]
    #[ignore = "regenerates a checked-in fixture"]
    fn write_the_typescript_fixture() {
        let (key, certificate, authority) = key_and_chain();
        let cms = sign_cms(
            &[0x42; 32],
            &key,
            std::slice::from_ref(&certificate),
            "2026-09-04T14:30:00Z",
        )
        .expect("signing should succeed");
        std::fs::write("../../tests/fixtures/signature.der", cms).expect("the fixture is written");
        // The authority the signature chains to, so a test can accept it as an
        // anchor. A certificate is public by nature; nothing secret is written.
        std::fs::write("../../tests/fixtures/authority.der", authority)
            .expect("the fixture is written");
    }

    #[test]
    fn reads_the_instant_the_caller_states() {
        // 2026-09-04T14:30:00Z
        assert_eq!(parse_iso("2026-09-04T14:30:00Z"), Some(1_788_532_200));
        assert_eq!(parse_iso("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_iso("not a date"), None);
    }
}
